require 'optparse'
require 'libosctl'
require 'nodectld/config'
require 'nodectld/daemon'
require 'nodectld/remote_control'
require 'nodectld/transaction_watchdog'
require 'nodectld/watchdog_db_probe'
require 'nodectld/watchdog_policy'
require 'io/wait'
require 'timeout'

module NodeCtld
  class Cli
    include OsCtl::Lib::Utils::Log

    WATCHDOG_CHECK_INTERVAL = 30
    WATCHDOG_RPC_TIMEOUT = 10

    def self.run
      new.run
    end

    def run
      options = {
        config: '/etc/vpsadmin/nodectld.yml',
        check: false,
        logger: :stdout,
        wrapper: true,
        watchdog: true
      }

      OptionParser.new do |opts|
        opts.on('-c', '--config [CONFIG FILE]', 'Config file') do |cfg|
          options[:config] = cfg
        end

        opts.on('-k', '--check', 'Check config file syntax') do
          options[:check] = true
        end

        opts.on('-l', '--log LOGGER', %w[syslog stdout]) do |v|
          options[:logger] = v.to_sym
        end

        opts.on(
          '--log-facility FACILITY',
          'Syslog facility, see man syslog(3), lowercase without LOG_ prefix'
        ) do |v|
          options[:log_facility] = v
        end

        opts.on(
          '-w', '--[no-]wrapper',
          "Run script in wrapper or not - auto restart won't work"
        ) do |w|
          options[:wrapper] = w
        end

        opts.on('--[no-]watchdog', 'Run watchdog') do |v|
          opts[:watchdog] = v
        end

        opts.on_tail('-h', '--help', 'Show this message') do
          puts opts
          exit
        end
      end.parse!

      if options[:check]
        c = NodeCtld::AppConfig.new(options[:config])
        puts 'Config seems ok' if c.load
        exit
      end

      executable = File.expand_path($0)

      OsCtl::Lib::Logger.setup(options[:logger], facility: options[:log_facility])

      # Load config
      $CFG = NodeCtld::AppConfig.new(options[:config])
      exit(false) unless $CFG.load(false)

      if options[:wrapper]
        log('nodectld wrapper starting')
        run_wrapper(watchdog: options[:watchdog])
        return
      end

      run_daemon
    end

    protected

    def run_wrapper(watchdog:)
      @stop = false
      @stop_queue = OsCtl::Lib::Queue.new
      @watchdog_queue = OsCtl::Lib::Queue.new

      loop do
        r, w = IO.pipe

        daemon_started_at = monotonic_now
        pid = Process.fork do
          reset_child_signal_handlers
          $stdout.reopen(w)
          $stderr.reopen(w)
          r.close

          run_daemon
        end

        @daemon_pid = pid
        w.close

        Signal.trap('CHLD') do
          next if r.nil?

          r.close
          r = nil
        end

        %w[TERM INT].each do |sig|
          Signal.trap(sig) do
            next if @stop

            @stop = true
            @stop_thread = Thread.new { stop_daemon(pid) }
          end
        end

        Signal.trap('HUP') do
          Process.kill('HUP', pid)
        end

        if watchdog
          @watchdog_thread = Thread.new { run_watchdog(pid, daemon_started_at:) }
        end

        begin
          r.each do |line|
            log(:unknown, line)
          end
        rescue IOError
          r = nil
        end

        Process.waitpid(pid)
        @daemon_pid = nil
        @stop_queue << pid

        if watchdog
          @watchdog_queue << :stop
          @watchdog_thread.join
        end

        if @stop
          @stop_thread.join if @stop_thread
          return
        end

        case $?.exitstatus
        when NodeCtld::EXIT_OK, NodeCtld::EXIT_STOP
          log 'Stopping daemon'
          exit

        when NodeCtld::EXIT_RESTART
          log 'Restarting daemon'
          r.close if r
          next

        else
          log "Daemon crashed with exit status #{$?.exitstatus}"
          exit(false)
        end
      end
    end

    def run_daemon
      $CFG.load_db_settings

      log(:info, :init, 'nodectld starting')

      Thread.abort_on_exception = true
      nodectld = NodeCtld::Daemon.new
      nodectld.init
      nodectld.start
    end

    def stop_daemon(pid)
      log 'Killing daemon'
      Process.kill('TERM', pid)

      v = @stop_queue.pop(timeout: 60)
      return if v == pid

      log 'Sending SIGKILL'
      Process.kill('KILL', pid)
    end

    def run_watchdog(pid, daemon_started_at:)
      policy = WatchdogPolicy.new(pid:, started_at: daemon_started_at)
      @watchdog_followup_at = @watchdog_followup_key = @watchdog_deferred = nil
      normal_check_at = monotonic_now + WATCHDOG_CHECK_INTERVAL

      loop do
        deadline = [normal_check_at, @watchdog_followup_at].compact.min
        event = @watchdog_queue.pop(timeout: [deadline - monotonic_now, 0].max)
        break if event == :stop || !watchdog_child?(pid)

        normal_due = monotonic_now >= normal_check_at
        expected_probe = normal_due ? nil : @watchdog_followup_key
        @watchdog_followup_at = nil
        observed = policy.observe(read_watchdog_status, now: monotonic_now, expected_probe:)

        if observed.snapshot.nil?
          @watchdog_followup_key = nil
          log "Watchdog: local control unavailable for #{observed.control.stale_for.to_i} seconds" if observed.control.warn
          if observed.action == :restart
            stop_for_watchdog(pid, reasons: ['control_unavailable'])
            break
          end
        else
          if normal_due && observed.action != :stopping && !log_watchdog_observation(observed)
            policy.observe(nil, now: monotonic_now)
            @watchdog_followup_at = @watchdog_followup_key = nil
            normal_check_at = monotonic_now + WATCHDOG_CHECK_INTERVAL
            next
          end
          if normal_due && observed.action != :stopping &&
             [observed.transaction, observed.amqp].any? { |result| result.debug && !result.restart }
            observed = policy.observe(read_watchdog_status, now: monotonic_now)
            unless observed.snapshot
              @watchdog_followup_at = @watchdog_followup_key = nil
              normal_check_at = monotonic_now + WATCHDOG_CHECK_INTERVAL
              next
            end
          end
          authorized = watchdog_authorization(policy, observed, request: normal_due, expected_probe:)
          if authorized && watchdog_child?(pid)
            stop_for_watchdog(pid, reasons: authorized.reasons, db: 'healthy')
            break
          end
        end

        # A read-only early result never moves the ordinary check cadence.
        normal_check_at = monotonic_now + WATCHDOG_CHECK_INTERVAL if normal_due
      end
    end

    def watchdog_child?(pid)
      !@stop && @daemon_pid == pid
    end

    def stop_for_watchdog(pid, reasons:, db: nil)
      return unless watchdog_child?(pid)

      @stop = true
      message = "Watchdog: restart reasons=#{reasons.join(',')}"
      message += " db=#{db}" if db
      log message
      stop_daemon(pid)
    end

    def read_watchdog_status(params: {})
      get_daemon_response(:watchdog_status, params:)
    rescue StandardError => e
      log "Watchdog: Failed to check daemon status: #{e.class}"
      nil
    end

    def log_watchdog_observation(observed)
      available = true
      { transaction: observed.transaction, amqp: observed.amqp }.each do |reason, result|
        label = reason == :transaction ? 'transaction polling' : 'AMQP'
        log "Watchdog: #{label} recovered after #{result.recovered_from.to_i} seconds" if result.recovered_from
        if result.warn
          log "Watchdog: #{label} is #{reason == :transaction ? 'stale' : 'blocked'} for " \
              "#{result.stale_for.to_i}/#{TransactionWatchdog::RESTART_AFTER} seconds"
        end
        if result.debug && !result.restart && !log_watchdog_debug(result.stale_for, amqp: reason == :amqp)
          available = false
        end
      end
      available
    end

    def watchdog_authorization(policy, observed, request:, expected_probe: nil)
      if observed.key.nil?
        @watchdog_followup_at = @watchdog_followup_key = @watchdog_deferred = nil
        return
      end

      if @watchdog_followup_key && @watchdog_followup_key.first != observed.key
        @watchdog_followup_at = @watchdog_followup_key = nil
      end
      probe = observed.snapshot[:watchdog_db] || {}
      state = observed.db_state
      # Log the completed failure before a new asynchronous attempt replaces it.
      log_watchdog_deferred(observed.reasons, state) unless state == 'healthy'
      current = observed
      if request && observed.action == :defer
        current = policy.observe(read_watchdog_status(params: { verify_watchdog: observed.key }), now: monotonic_now)
        if current.snapshot.nil? || current.key != observed.key
          @watchdog_followup_at = @watchdog_followup_key = nil
          return
        end
      end

      latest = current.snapshot[:watchdog_db] || {}
      key = [current.key, latest[:attempt]]
      return if expected_probe && key != expected_probe

      if request && latest[:state].to_s == 'pending' && latest[:episode] == current.key &&
         latest[:attempt] && latest[:attempt] != probe[:attempt] &&
         WatchdogPolicy.time?(latest[:started_at], now: monotonic_now) && @watchdog_followup_key != key
        @watchdog_followup_key = key
        @watchdog_followup_at = latest[:started_at] + WatchdogDbProbe::BUDGET
      end
      if current.action != :restart
        log_watchdog_deferred(current.reasons, current.db_state)
        return
      end

      @watchdog_deferred = nil
      current
    end

    def log_watchdog_deferred(reasons, state)
      diagnostic = [reasons, state]
      return if @watchdog_deferred == diagnostic

      @watchdog_deferred = diagnostic
      log "Watchdog: deferred reasons=#{reasons.join(',')} db=#{state}"
    end

    def get_daemon_response(command, params: {})
      sock = nil
      deadline = monotonic_now + WATCHDOG_RPC_TIMEOUT

      Timeout.timeout(
        WATCHDOG_RPC_TIMEOUT,
        Timeout::Error,
        'nodectld remote control timed out'
      ) do
        sock = UNIXSocket.new(NodeCtld::RemoteControl::SOCKET)
        _greetings = remote_receive(sock, deadline:)

        sock.puts({ command:, params: }.to_json)

        remote_receive(sock, deadline:)
      end
    ensure
      sock&.close
    end

    def remote_receive(sock, deadline:)
      buf = ''

      loop do
        remaining = deadline - monotonic_now
        raise Timeout::Error, 'nodectld remote control timed out' if remaining <= 0

        readable = sock.wait_readable(remaining)
        raise Timeout::Error, 'nodectld remote control timed out' if readable.nil?

        m = sock.recv(1024)
        raise EOFError, 'nodectld remote control closed the connection' if m.empty?

        buf += m
        break if m.end_with?("\n")
      end

      JSON.parse(buf, symbolize_names: true)
    end

    def log_watchdog_debug(stale_for, amqp: false)
      if amqp
        log "Watchdog: AMQP is blocked for #{stale_for.to_i} seconds, collecting AMQP backtraces"
        response = get_daemon_response(:watchdog_debug)
        return false unless response[:status] == 'ok'

        Array(response.dig(:response, :amqp_threads)).each do |thread|
          log "Watchdog: AMQP thread status: #{thread[:status].inspect}"
          thread[:backtrace].each { |line| log "Watchdog: AMQP backtrace: #{line}" }
        end
        return true
      end

      log "Watchdog: transaction polling is stale for #{stale_for.to_i} seconds, " \
          'collecting transaction-loop backtrace'
      response = get_daemon_response(:watchdog_debug)

      unless response[:status] == 'ok'
        log "Watchdog: Failed to collect transaction-loop backtrace: #{response.inspect}"
        return false
      end

      thread = response[:response][:transaction_thread]
      log "Watchdog: transaction-loop thread status: #{thread[:status].inspect}"
      thread[:backtrace].each { |line| log "Watchdog: transaction-loop backtrace: #{line}" }
      true
    rescue StandardError => e
      log "Watchdog: Failed to collect transaction-loop backtrace: #{e.message} (#{e.class})"
      false
    end

    def reset_child_signal_handlers
      %w[CHLD TERM INT HUP].each { |signal| Signal.trap(signal, 'DEFAULT') }
    end

    def monotonic_now
      Process.clock_gettime(Process::CLOCK_MONOTONIC)
    end
  end
end
