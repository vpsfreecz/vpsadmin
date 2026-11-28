require 'json'
require 'libosctl'
require 'securerandom'

module NodeCtld
  class RpcClient
    SETUP_RETRIES = 10
    SETUP_RETRY_DELAY = 10

    class Error < ::StandardError; end

    class Timeout < Error; end

    def self.run
      rpc = new
      yield(rpc)
    ensure
      rpc.close if rpc
    end

    include OsCtl::Lib::Utils::Log

    def initialize
      @response = nil
      @debug = $CFG.get(:rpc_client, :debug)
      setup_channel
    end

    def close
      NodeBunny.required_operation(:rpc_close) do
        @reply_queue.delete
        @channel.close
      end
    end

    # The caller retains this token and the exact facts after an uncertain reply.
    def create_incident_report(request_token:, **facts)
      send_write_request('create_incident_report', kwargs: facts.merge(request_token:))
    end

    def get_node_config
      send_read_request('get_node_config')
    end

    def list_pools
      send_read_request('list_pools')
    end

    # @param pool_id [Integer]
    # @param properties [Array<String>]
    def list_pool_dataset_properties(pool_id, properties)
      send_read_request('list_pool_dataset_properties', args: [pool_id, properties])
    end

    def list_vps_status_check
      send_read_request('list_vps_status_check')
    end

    def list_vps_network_interfaces
      send_read_request('list_vps_network_interfaces')
    end

    def find_vps_network_interface(vps_id, vps_name)
      send_read_request('find_vps_network_interface', args: [vps_id, vps_name])
    end

    def list_running_vps_ids
      send_read_request('list_running_vps_ids')
    end

    # @param pool_id [Integer]
    # @yieldparam [Hash] user namespace map
    def each_vps_user_namespace_map(pool_id, &block)
      from_id = nil

      loop do
        vps_maps = send_read_request(
          'list_vps_user_namespace_maps',
          args: [pool_id],
          kwargs: {
            from_id:,
            limit: 50
          }
        )

        break if vps_maps.empty?

        vps_maps.each(&block)
        from_id = vps_maps.last['vps_id']
      end
    end

    # @yieldparam [Hash] export
    def each_export(&block)
      from_id = nil

      loop do
        exports = send_read_request(
          'list_exports',
          kwargs: {
            from_id:,
            limit: 50
          }
        )

        break if exports.empty?

        exports.each(&block)
        from_id = exports.last['id']
      end

      nil
    end

    # @param token [String]
    # @return [Integer, nil] VPS id
    def authenticate_console_session(token)
      send_read_request('authenticate_console_session', args: [token])
    end

    def log_type
      'rpc'
    end

    protected

    attr_reader :lock, :condition, :call_id
    attr_accessor :response

    def setup_channel
      NodeBunny.required_operation(:rpc_setup) { |token| setup_channel_with_retries(token) }
    end

    def setup_channel_with_retries(token)
      SETUP_RETRIES.times do |i|
        return setup_channel_once(token)
      rescue ::Timeout::Error
        # NodeBunny recovers the connection before propagating a channel-open
        # timeout. Later setup methods use per-channel continuations, so leave
        # a timed-out channel registered until the connection is closed or
        # recovered and its number cannot be reused for a delayed reply.
        @channel = nil
        @exchange = nil
        @reply_queue = nil

        log(:warn, "[#{i + 1}/#{SETUP_RETRIES}] Timeout while setting up RPC channel")
        sleep(SETUP_RETRY_DELAY)
      end

      setup_channel_once(token)
    end

    def setup_channel_once(token)
      @channel = nil
      @channel = NodeBunny.create_channel
      @exchange = @channel.direct(NodeBunny.exchange_name)
      setup_reply_queue
    rescue ::Timeout::Error
      # Channel-open timeouts were observed before NodeBunny forced recovery.
      # Later setup timeouts are new failures, even on the same retry token.
      NodeBunny.watchdog.operation_failed(token, propagated: @channel.nil?)
      raise
    end

    def setup_reply_queue
      @lock = Mutex.new
      @condition = ConditionVariable.new
      that = self
      @reply_queue = @channel.queue('', exclusive: true)
      @reply_queue.bind(@exchange, routing_key: @reply_queue.name)

      @reply_queue.subscribe do |_delivery_info, properties, payload|
        if properties.correlation_id == that.call_id
          that.lock.synchronize do
            that.response = JSON.parse(payload)
            that.condition.signal
          end
        end
      end
    end

    def send_read_request(command, args: [], kwargs: {}, attempts: 30)
      send_request(command, args:, kwargs:, attempts:)
    end

    def send_write_request(command, args: [], kwargs: {}, attempts: 1)
      send_request(command, args:, kwargs:, attempts:)
    end

    def send_request(command, args: [], kwargs: {}, attempts: 1)
      attempt_counter = 1

      loop do
        begin
          resp = send_and_receive(command, args:, kwargs:)
        rescue Timeout
          log(:warn, "request id=#{@call_id[0..7]} attempt=#{attempt_counter}/#{attempts} timed out while waiting for a response")

          raise if attempt_counter >= attempts

          attempt_counter += 1
          sleep(5)
          next
        end

        return resp.fetch('response') if resp.fetch('status')

        if resp['retry']
          log(:debug, "response id=#{@call_id[0..7]} status=false message=#{resp['message']} retry=true")
          sleep(5)
          next
        end

        raise Error, @response.fetch('message', 'Server error')
      end
    end

    def send_and_receive(command, args:, kwargs:)
      @call_id = generate_uuid
      @response = nil

      if @debug
        t1 = Time.now
        log(:debug, "request id=#{@call_id[0..7]} command=#{command} args=#{args.inspect} kwargs=#{kwargs.inspect}")
      end

      request_generation = NodeBunny.watchdog.snapshot[:generation]
      NodeBunny.publish_wait(
        @exchange,
        {
          command:,
          args:,
          kwargs:
        }.to_json,
        persistent: true,
        content_type: 'application/json',
        routing_key: 'rpc',
        correlation_id: @call_id,
        reply_to: @reply_queue.name
      )

      wait_secs = 0
      timeout = 5

      @lock.synchronize do
        loop do
          waited = @condition.wait(@lock, timeout)
          wait_secs += waited || timeout

          if @response
            break
          elsif wait_secs > $CFG.get(:rpc_client, :hard_timeout)
            raise Timeout, "No reply for #{wait_secs}s command=#{command}"
          elsif wait_secs > $CFG.get(:rpc_client, :soft_timeout)
            log(:warn, "request waiting secs=#{wait_secs} id=#{@call_id[0..7]} command=#{command}")
          end
        end
      end

      if @debug
        log(:debug, "response id=#{@call_id[0..7]} time=#{(Time.now - t1).round(3)}s value=#{@response.inspect}")
      end

      NodeBunny.rpc_succeeded(generation: request_generation)
      @response
    end

    def generate_uuid
      SecureRandom.hex(20)
    end
  end
end
