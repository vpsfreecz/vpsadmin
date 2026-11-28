require 'nodectld/transaction_watchdog'
require 'nodectld/watchdog_db_probe'

module NodeCtld
  # Local metadata only. SQL authorizes the complete current set of due reasons.
  class WatchdogPolicy
    Result = Struct.new(:snapshot, :control, :transaction, :amqp, :reasons, :key, :action, :db_state)

    def initialize(pid:, started_at:)
      @pid = pid
      @started_at = started_at
      @control = TransactionWatchdog.new(started_at:)
      @transaction = TransactionWatchdog.new(started_at:)
      @amqp = TransactionWatchdog.new(started_at:)
    end

    def observe(response, now:, expected_probe: nil)
      snapshot = response[:response] if response.is_a?(Hash) && response[:status] == 'ok'
      unless self.class.valid_snapshot?(snapshot, pid: @pid, now:) &&
             snapshot[:start_monotonic] >= @started_at &&
             (@daemon_start.nil? || snapshot[:start_monotonic] == @daemon_start)
        control = @control.observe(now:)
        return Result.new(control:, reasons: control.restart ? ['control_unavailable'] : [],
                          action: control.restart ? :restart : :unavailable)
      end

      @daemon_start ||= snapshot[:start_monotonic]
      control = @control.observe(now:, last_check: now)
      return Result.new(snapshot:, control:, reasons: [], action: :stopping) if snapshot[:stopping]

      transaction = @transaction.observe(now:, last_check: self.class.progress(snapshot) || @started_at)
      amqp = @amqp.observe(now:, last_check: snapshot[:amqp][:started_at] || now)
      decision = self.class.decision(snapshot, now:, initial_progress: @started_at)
      state = self.class.db_state(snapshot[:watchdog_db], key: decision[:key], now:)
      if expected_probe && expected_probe != [decision[:key], snapshot[:watchdog_db][:attempt]]
        state = 'unknown'
      end
      action = if decision[:key].nil?
                 :healthy
               elsif state == 'healthy'
                 :restart
               else
                 :defer
               end
      Result.new(snapshot:, control:, transaction:, amqp:, action:, db_state: state, **decision)
    end

    def self.time?(value, now:)
      value.is_a?(Numeric) && value.real? && value.finite? && value >= 0 && value <= now
    end

    def self.valid_snapshot?(snapshot, pid:, now:)
      return false unless snapshot.is_a?(Hash) && snapshot[:pid].is_a?(Integer) && snapshot[:pid] == pid &&
                          time?(snapshot[:start_monotonic], now:)
      return false unless [true, false].include?(snapshot[:stopping])
      return false unless %i[last_transaction_progress_monotonic last_transaction_check_monotonic
                             amqp watchdog_db].all? { |field| snapshot.has_key?(field) }
      return false unless snapshot[:watchdog_db].is_a?(Hash)

      return false unless %i[last_transaction_progress_monotonic last_transaction_check_monotonic].all? do |field|
        snapshot[field].nil? || time?(snapshot[field], now:)
      end

      amqp = snapshot[:amqp]
      return false unless amqp.is_a?(Hash) && %i[episode started_at settling_until].all? { |field| amqp.has_key?(field) }
      return false unless amqp[:settling_until].nil? ||
                          (amqp[:settling_until].is_a?(Numeric) && amqp[:settling_until].real? &&
                           amqp[:settling_until].finite?)

      if amqp[:started_at].nil?
        amqp[:episode].nil?
      else
        amqp[:episode].is_a?(Integer) && amqp[:episode] > 0 && time?(amqp[:started_at], now:)
      end
    end

    def self.progress(snapshot)
      snapshot[:last_transaction_progress_monotonic] || snapshot[:last_transaction_check_monotonic]
    end

    def self.db_state(probe, key:, now:)
      return 'unknown' unless key && probe.is_a?(Hash) && probe[:episode] == key &&
                              probe[:attempt].is_a?(Integer) && probe[:attempt] > 0
      return 'healthy' if time?(probe[:completed_at], now:) && WatchdogDbProbe.eligible?(probe, episode: key, now:)
      return 'stale' if probe[:state].to_s == 'healthy'

      %w[failed pending overrun].include?(probe[:state].to_s) ? probe[:state].to_s : 'unknown'
    end

    def self.decision(snapshot, now:, initial_progress:)
      transaction = progress(snapshot)
      transaction_due = now - (transaction || initial_progress) >= TransactionWatchdog::RESTART_AFTER
      amqp = snapshot.fetch(:amqp)
      amqp_due = amqp[:started_at] && now - amqp[:started_at] >= TransactionWatchdog::RESTART_AFTER &&
                 !(amqp[:settling_until] && now < amqp[:settling_until])
      reasons = []
      reasons << 'transaction' if transaction_due
      reasons << 'amqp' if amqp_due
      key = unless reasons.empty?
              [snapshot[:pid], snapshot[:start_monotonic],
               transaction_due ? (transaction || ['initial', initial_progress]) : nil,
               amqp_due ? [amqp[:episode], amqp[:started_at]] : nil]
            end
      { reasons:, key: }
    end

    # The child has no fork clock. Accept the wrapper's initial sentinel only
    # until actual progress exists, within this same incarnation's startup.
    def self.initial_progress(key, snapshot:)
      initial = key[2] if key.is_a?(Array)
      if progress(snapshot).nil? && initial.is_a?(Array) && initial.first == 'initial' &&
         time?(initial[1], now: snapshot[:start_monotonic])
        initial[1]
      else
        snapshot[:start_monotonic]
      end
    end
  end
end
