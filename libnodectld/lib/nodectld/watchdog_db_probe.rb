require 'mysql2'

module NodeCtld
  # One independent table read, never the business connection's reconnect loop.
  class WatchdogDbProbe
    BUDGET = 10
    FRESH_FOR = 30
    QUERY = 'SELECT 1 FROM transactions LIMIT 1'.freeze

    def initialize(config:, clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) },
                   client: Mysql2::Client, spawn: ->(&block) { Thread.new(&block) })
      @config = config
      @clock = clock
      @client = client
      @spawn = spawn
      @mutex = Mutex.new
      @attempt = 0
      @host_offset = 0
      @running = nil
      @result = { state: :unknown }
    end

    def snapshot(episode:, request: false)
      config = current_config
      launch = nil
      result = @mutex.synchronize do
        now = @clock.call
        if config.nil? || !@config_reference.equal?(config)
          @config_reference = config
          @result = { state: :unknown }
        end
        if @running && @result[:attempt] == @running && now - @result[:started_at] >= BUDGET
          @result[:state] = :overrun
        end
        if request && config && !@running && !self.class.eligible?(@result, episode:, now:)
          @attempt += 1
          @result = { attempt: @attempt, episode:, state: :pending, started_at: now }
          @running = @attempt
          launch = [@attempt, now + BUDGET, @host_offset, detached_config(config), config]
          @host_offset += 1
        end
        @result.dup
      end
      begin
        @spawn.call { run(*launch) } if launch
      rescue StandardError
        @mutex.synchronize do
          @running = nil if @running == launch.first
          @result = @result.merge(state: :failed, error: :thread) if @result[:attempt] == launch.first
        end
      end
      result
    end

    def self.eligible?(result, episode:, now:)
      result[:state].to_s == 'healthy' && result[:episode] == episode &&
        result[:completed_at].is_a?(Numeric) && now >= result[:completed_at] &&
        now - result[:completed_at] <= FRESH_FOR
    end

    protected

    def current_config
      value = @config.call
      value if value.is_a?(Hash)
    rescue StandardError
      nil
    end

    def detached_config(config)
      config.slice(:hosts, :host, :user, :pass, :name).transform_values do |value|
        if value.is_a?(Array)
          value.map { |host| host.is_a?(String) ? host.dup : host }
        else
          value.is_a?(String) ? value.dup : value
        end
      end
    end

    def run(attempt, deadline, offset, config, reference)
      healthy = false
      category = :connection
      hosts = Array(config[:hosts]).dup
      hosts << config[:host] if hosts.empty? && config[:host]
      hosts.rotate(offset).each do |host|
        remaining = deadline - @clock.call
        phase_timeout = (remaining / 3).floor
        break if phase_timeout < 1

        connection = nil
        begin
          connection = @client.new(
            host:, username: config[:user], password: config[:pass], database: config[:name],
            encoding: 'utf8', ssl_mode: :disabled,
            connect_timeout: phase_timeout, read_timeout: phase_timeout, write_timeout: phase_timeout
          )
          break if deadline - @clock.call < phase_timeout

          category = :query
          connection.query(QUERY)
          healthy = @clock.call < deadline
          break
        rescue Mysql2::Error, IOError, SystemCallError
          # A finite host pass with no retry sleep; never publish exception text.
        ensure
          begin
            connection&.close
          rescue StandardError
            # Closing must not prevent the in-flight marker from being released.
          end
        end
      end
    rescue StandardError
      category = :internal
    ensure
      current = current_config
      @mutex.synchronize do
        if !current.equal?(reference)
          @config_reference = current
          @result = { state: :unknown }
        elsif @result[:attempt] == attempt
          now = @clock.call
          @result = @result.merge(
            state: if now >= deadline
                     :overrun
                   else
                     healthy ? :healthy : :failed
                   end,
            completed_at: now, error: healthy ? nil : category
          )
        end
        @running = nil if @running == attempt
      end
    end
  end
end
