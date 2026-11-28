require 'bunny'
require 'libosctl'
require 'monitor'
require 'singleton'
require 'nodectld/amqp_watchdog'

module NodeCtld
  class NodeBunny
    include Singleton
    include OsCtl::Lib::Utils::Log

    class << self
      def connect
        instance
      end

      %i[create_channel publish_wait publish_drop exchange_name queue_name watchdog required_operation rpc_succeeded].each do |v|
        define_method(v) do |*args, **kwargs, &block|
          instance.send(v, *args, **kwargs, &block)
        end
      end
    end

    attr_reader :watchdog

    def initialize
      @watchdog = AmqpWatchdog.new
      @channel_creation_mutex = Mutex.new
      @connection_recovery_mutex = Monitor.new
      @connection_recovery_condition = @connection_recovery_mutex.new_cond
      @connection_recovery_generation = 0
      @connection_recovering = false
      @timed_out_channels = []

      opts = {
        hosts: $CFG.get(:rabbitmq, :hosts),
        vhost: $CFG.get(:rabbitmq, :vhost),
        username: $CFG.get(:rabbitmq, :username),
        password: $CFG.get(:rabbitmq, :password)
      }

      logger = OsCtl::Lib::Logger.get

      if logger
        # Our logger logs debug messages, which we do not need from bunny
        bunny_logger = logger.clone
        bunny_logger.level = Logger::INFO
        opts[:logger] = bunny_logger
      else
        opts[:log_file] = $stderr
      end

      @connection = ::Bunny.new(**opts)
      @connection.before_recovery_attempt_starts { connection_recovery_started }
      @connection.after_recovery_completed { connection_recovered }

      begin
        @connection.start
      rescue Bunny::TCPConnectionFailed
        log(:info, 'Retry in 15s')
        sleep(15)
        retry
      end
      @watchdog.ready
    end

    def required_operation(kind)
      token = @watchdog.started(kind)
      failed = false
      success = false
      result = yield(token)
      success = true
      result
    rescue ::Timeout::Error, Bunny::ConnectionClosedError, Bunny::NetworkFailure,
           Bunny::TCPConnectionFailed, IOError, SystemCallError
      failed = true
      raise
    ensure
      @watchdog.finished(token, failed:, success:) if token
    end

    def rpc_succeeded(generation:)
      @watchdog.rpc_succeeded(generation:)
    end

    # Call {Bunny::Session#create_channel} and handle connection errors
    #
    # If the connection is closed, this method blocks until bunny's auto-recovery
    # process fixes it and the channel can be created.
    #
    # @return [Bunny::Channel]
    def create_channel
      required_operation(:channel) do |token|
        @channel_creation_mutex.synchronize do
          until @connection.open?
            log(:info, 'Waiting for recovery to create a channel')
            sleep(5)
          end

          channels_before = registered_channels

          begin
            @connection.create_channel
          rescue ::Timeout::Error
            @watchdog.operation_failed(token)
            recover_connection(registered_channels - channels_before)
            raise
          rescue RuntimeError => e
            # Bunny returns RuntimeError when the connection is closed
            # and recovery is in progress
            raise unless e.message.include?('this connection is not open')

            sleep(5)

            until @connection.open?
              log(:info, 'Waiting for recovery to create a channel')
              sleep(5)
            end

            retry
          end
        end
      end
    end

    # Call {Bunny::Exchange#publish} and handle connection closed errors
    def publish_wait(exchange, msg, **)
      required_operation(:publish) { publish_required_message(exchange, msg, **) }
    end

    def publish_required_message(exchange, msg, **)
      @connection_recovery_mutex.synchronize do
        while @connection_recovering
          log(:info, 'publish_wait: waiting for connection and channel recovery')
          @connection_recovery_condition.wait
        end

        exchange.publish(msg, **)
      end
    rescue Bunny::ConnectionClosedError
      log(:warn, 'publish_wait: connection currently closed, retry in 15s')
      sleep(15)
      retry
    end
    protected :publish_required_message

    # Call {Bunny::Exchange#publish} and drop message if the connection is closed
    def publish_drop(exchange, msg, **)
      publisher_gate_locked = @connection_recovery_mutex.try_enter

      unless publisher_gate_locked
        log(:warn, 'publish_drop: publisher gate busy, message dropped')
        return false
      end

      if @connection_recovering
        log(:warn, 'publish_drop: connection recovery in progress, message dropped')
        return false
      end

      exchange.publish(msg, **)
      true
    rescue Bunny::ConnectionClosedError, Bunny::ChannelAlreadyClosed
      log(:warn, 'publish_drop: connection currently closed, message dropped')
      false
    ensure
      @connection_recovery_mutex.exit if publisher_gate_locked
    end

    # @return [String]
    def exchange_name
      "node:#{$CFG.get(:vpsadmin, :node_name)}"
    end

    # @param [String] name
    # @return [String]
    def queue_name(name)
      "node:#{$CFG.get(:vpsadmin, :node_name)}:#{name}"
    end

    def log_type
      'node-bunny'
    end

    protected

    # Bunny uses one connection-wide continuation queue for channel.open-ok.
    # A timed-out open therefore poisons the connection for the next channel
    # creation. Close the transport to make Bunny reset that queue and recover
    # all existing channels before the timeout is propagated to the caller.
    def recover_connection(timed_out_channels)
      generation = @connection_recovery_mutex.synchronize do
        @timed_out_channels.concat(timed_out_channels)
        @connection_recovery_generation
      end

      log(:warn, 'Channel creation timed out, recovering RabbitMQ connection')
      @connection.close_transport

      @connection_recovery_mutex.synchronize do
        @connection_recovery_condition.wait while @connection_recovery_generation == generation
      end
    end

    # Close the publisher gate and remove channels whose open timed out after
    # the old transport is closed and before Bunny recovers registered channels
    # on the new transport.
    def connection_recovery_started
      @watchdog.recovery_started
      channels = @connection_recovery_mutex.synchronize do
        @connection_recovering = true
        ret = @timed_out_channels
        @timed_out_channels = []
        ret
      end

      channels.each { |channel| @connection.unregister_channel(channel) }
    end

    def connection_recovered
      @connection_recovery_mutex.synchronize do
        @connection_recovering = false
        @connection_recovery_generation += 1
        @connection_recovery_condition.broadcast
      end
      @watchdog.recovery_completed
    end

    # Bunny has no public channel registry. Keep the compatibility-sensitive
    # access isolated so a timed-out opening channel can be excluded from
    # automatic recovery instead of leaking on every retry.
    def registered_channels
      mutex = @connection.instance_variable_get(:@channel_mutex)
      channels = @connection.instance_variable_get(:@channels)

      mutex.synchronize { channels.values.dup }
    end
  end
end
