require 'nodectld/transaction_watchdog'

module NodeCtld
  # Metadata only: never take a Bunny lock or perform I/O under this mutex.
  class AmqpWatchdog
    SETTLE_AFTER = 30

    def initialize(clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) })
      @clock = clock
      @mutex = Mutex.new
      @operations = {}
      @sequence = 0
      @episode = 0
      @generation = 0
      @ready = false
      @recovering = false
    end

    def ready
      @mutex.synchronize { @ready = @stable_eligible = true }
    end

    def started(kind)
      @mutex.synchronize do
        now = @clock.call
        start_episode(now)
        @sequence += 1
        @operations[@sequence] = { kind:, started_at: now, generation: @generation, thread: Thread.current }
        @stable_since = @settling_until = nil
        @sequence
      end
    end

    def finished(token, failed: false, success: !failed)
      @mutex.synchronize do
        operation = @operations[token]
        operation_failure(token) if failed && !operation&.dig(:failed)
        @operations.delete(token)
        if success && @ready && !@recovering && operation && operation[:generation] == @generation
          @stable_eligible = true
        end
        if !@failed && !@recovering && !@operations.empty?
          @started_at = @operations.values.map { |operation| operation[:started_at] }.min
        end
        reconcile(@clock.call)
      end
    end

    # Record at detection, before a forced recovery can complete. A delayed
    # re-raise for this token must not invalidate that newer completed pass.
    def operation_failed(token, propagated: false)
      @mutex.synchronize { operation_failure(token, propagated:) }
    end

    def recovery_started
      @mutex.synchronize do
        start_episode(@clock.call)
        failure(transport: true)
        @recovering = true
      end
    end

    def recovery_completed
      @mutex.synchronize do
        @generation += 1
        @ready = true
        @stable_eligible = true
        @recovering = false
        reconcile(@clock.call)
      end
    end

    def rpc_succeeded(generation: @generation)
      @mutex.synchronize do
        if @ready && !@recovering && generation == @generation
          @rpc_generation = @generation
          @stable_eligible = true
        end
        reconcile(@clock.call)
      end
    end

    def snapshot
      @mutex.synchronize do
        now = @clock.call
        reconcile(now)
        {
          episode: @started_at && @episode,
          started_at: @started_at,
          generation: @generation,
          recovering: @recovering,
          ready: @ready,
          settling_until: @settling_until,
          operations: @operations.values.map do |op|
            { kind: op[:kind], started_at: op[:started_at], thread_id: op[:thread].object_id }
          end
        }
      end
    end

    # Backtraces are deliberately collected outside the metadata critical section.
    def debug
      threads = @mutex.synchronize { @operations.values.map { |op| op[:thread] }.uniq }
      threads.map { |thread| { status: thread.status, backtrace: thread.backtrace || [] } }
    end

    protected

    def start_episode(now)
      return if @started_at

      @episode += 1
      @started_at = now
      @failed = false
      @settled_once = false
    end

    def operation_failure(token, propagated: false)
      operation = @operations[token]
      return unless operation

      operation[:failed] = true
      failure unless propagated
    end

    def failure(transport: false)
      @failed = true
      @ready = false if transport
      @stable_eligible = false
      @rpc_generation = @stable_since = @settling_until = nil
    end

    def reconcile(now)
      return unless @started_at
      return unless @ready && @stable_eligible && !@recovering && @operations.empty?

      @stable_since ||= now
      if !@failed || @rpc_generation == @generation || now - @stable_since >= SETTLE_AFTER
        @started_at = @stable_since = @settling_until = nil
        @failed = false
      elsif now - @started_at >= TransactionWatchdog::RESTART_AFTER && !@settled_once
        @settled_once = true
        @settling_until = now + SETTLE_AFTER
      end
    end
  end
end
