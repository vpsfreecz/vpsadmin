require 'mysql2'

module NodeCtld
  # One independent table read, never the business connection's reconnect loop.
  class WatchdogDbProbe
    BUDGET = 10
    FRESH_FOR = 30
    QUERY = 'SELECT 1 FROM transactions LIMIT 1'.freeze

    def initialize(config:, clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) },
                   client: Mysql2::Client, spawn: ->(&block) { Thread.new(&block) })
      @config = config.dup
      @clock = clock
      @client = client
      @spawn = spawn
      @mutex = Mutex.new
      @attempt = 0
      @host_offset = 0
      @running = false
      @result = { state: :unknown }
    end

    def snapshot(episode:, request: false)
      launch = nil
      result = @mutex.synchronize do
        now = @clock.call
        @result[:state] = :overrun if @running && now - @result[:started_at] >= BUDGET
        if request && !@running && !self.class.eligible?(@result, episode:, now:)
          @attempt += 1
          @result = { attempt: @attempt, episode:, state: :pending, started_at: now }
          @running = true
          launch = [@attempt, now + BUDGET, @host_offset]
          @host_offset += 1
        end
        @result.dup
      end
      @spawn.call { run(*launch) } if launch
      result
    rescue StandardError
      @mutex.synchronize do
        @running = false
        @result = @result.merge(state: :failed, error: :thread)
      end
    end

    def self.eligible?(result, episode:, now:)
      result[:state].to_s == 'healthy' && result[:episode] == episode &&
        result[:completed_at].is_a?(Numeric) && now >= result[:completed_at] &&
        now - result[:completed_at] <= FRESH_FOR
    end

    protected

    def run(attempt, deadline, offset)
      healthy = false
      category = :connection
      hosts = Array(@config[:hosts]).dup
      hosts << @config[:host] if hosts.empty? && @config[:host]
      hosts.rotate(offset).each do |host|
        remaining = deadline - @clock.call
        phase_timeout = (remaining / 3).floor
        break if phase_timeout < 1

        connection = nil
        begin
          connection = @client.new(
            host:, username: @config[:user], password: @config[:pass], database: @config[:name],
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
      @mutex.synchronize do
        if @result[:attempt] == attempt
          now = @clock.call
          @result = @result.merge(
            state: if now >= deadline
                     :overrun
                   else
                     healthy ? :healthy : :failed
                   end,
            completed_at: now, error: healthy ? nil : category
          )
          @running = false
        end
      end
    end
  end
end
