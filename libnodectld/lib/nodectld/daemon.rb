require 'digest/sha2'
require 'libosctl'
require 'nodectld/db'
require 'nodectld/command'
require 'nodectld/queues'
require 'nodectld/mount_reporter'
require 'nodectld/remote_control'
require 'nodectld/node_status'
require 'nodectld/vps_status'
require 'nodectld/storage_status'
require 'nodectld/shaper'
require 'nodectld/ct_top'
require 'nodectld/ct_monitor'
require 'nodectld/watchdog_db_probe'
require 'nodectld/watchdog_policy'
require 'nodectld/amqp_watchdog'

module NodeCtld
  EXIT_OK = 0
  EXIT_ERR = 1
  EXIT_STOP = 100
  EXIT_RESTART = 150

  class Daemon
    include OsCtl::Lib::Utils::Log

    # Positive keys are registered forward queues. Keep unsupported names and
    # defensive NULLs in separate partitions so neither can hide the other.
    FORWARD_QUEUES = (Queues::QUEUES - [:rollback]).freeze
    FORWARD_QUEUE_KEY = begin
      branches = FORWARD_QUEUES.map.with_index(1) { |queue, key| "WHEN X'#{queue.to_s.unpack1('H*')}' THEN #{key}" }
      "CASE BINARY queue #{branches.join(' ')} ELSE IF(queue IS NULL, -1, 0) END".freeze
    end
    FORWARD_COLUMNS = %w[
      id transaction_chain_id depends_on_id node_id done status priority queue urgent
      handle reversible user_id vps_id created_at started_at finished_at
    ].freeze
    FORWARD_PAYLOAD_COLUMNS = %w[input signature output].freeze
    FORWARD_VALIDATION_COLUMNS = (FORWARD_COLUMNS + %w[depencency_success chain_state chain_progress chain_size]).freeze
    private_constant :FORWARD_QUEUES, :FORWARD_QUEUE_KEY, :FORWARD_COLUMNS,
                     :FORWARD_PAYLOAD_COLUMNS, :FORWARD_VALIDATION_COLUMNS

    @@run = true
    @@exitstatus = EXIT_OK
    @@mutex = Mutex.new

    class << self
      attr_accessor :instance

      def safe_exit(status)
        @@mutex.synchronize do
          @@run = false
          @@exitstatus = status
        end
      end

      def register_subprocess(chain_id, pid)
        instance.block_chain(chain_id, pid)
      end
    end

    attr_reader :start_time, :ct_top, :node, :console, :queues,
                :last_transaction_check, :last_transaction_check_monotonic,
                :last_transaction_progress_monotonic,
                :start_monotonic, :transaction_thread, :vps_status

    def initialize
      self.class.instance = self
      @init = false
      @start_time = Time.new
      @start_monotonic = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      @cmd_counter = 0
      @threads = {}
      @blockers_mutex = Mutex.new
      @chain_blockers = {}
      @queues = Queues.new(self)
      @mount_reporter = MountReporter.new
      @remote_control = RemoteControl.new(self)
      @watchdog_db_probe = WatchdogDbProbe.new(config: -> { $CFG.try_db_config })
      NodeBunny.connect
      @amqp_watchdog = NodeBunny.watchdog
      @node = Node.new
      @pool_status = PoolStatus.new
      @node_status = NodeStatus.new(@pool_status)
      @dataset_expander = DatasetExpander.new
      @storage_status = StorageStatus.new(@dataset_expander)
      @vps_status = VpsStatus.new
      @kernel_log = KernelLog::Parser.new
      @exporter = Exporter.new(self)
      @osctl_exporter = OsCtlExporter.new
      @console = Console::Server.new
      if $CFG.get(:vpsadmin, :type) == :dns_server
        @dns_status = DnsStatus.new
        @dns_transfer_log = DnsTransferLog.new
      end
      NetAccounting.instance
      Shaper.instance
      TransactionVerifier.instance
    end

    def init
      @mount_reporter.start unless $CFG.minimal?

      @remote_control.start

      NetAccounting.init
      Shaper.init_node if $CFG.get(:shaper, :enable)
      @node.init
      Export.init if $CFG.get(:exports, :enable)

      @node_status.update

      @pool_status.init

      OsCtlUsers.setup
      @kernel_log.start if $CFG.get(:kernel_log, :enable)
      @exporter.start if $CFG.get(:exporter, :enable)
      @osctl_exporter.start if @osctl_exporter.enable?
      VpsSshHostKeys.instance
      VpsOsRelease.instance
      ExportMounts.instance
      @dataset_expander.start if @dataset_expander.enable?
      @storage_status.start if @storage_status.enable?
      @console.start if $CFG.get(:console, :enable)
      if $CFG.get(:vpsadmin, :type) == :dns_server
        @dns_status.start
        @dns_transfer_log.start
      end

      @init = true
    end

    def start
      @transaction_thread = Thread.current
      @transaction_thread.name = 'nodectld-transaction-loop'
      @cmd_db = nil
      @cmd_db_created = nil

      loop do
        sleep($CFG.get(:vpsadmin, :check_interval))

        run_threads
        work

        $stdout.flush
        $stderr.flush
      end
    end

    def work
      @queues.each_value do |queue|
        queue.delete_if do |_wid, w|
          unless w.working?
            c = w.cmd
            Db.open { |db| c.save(db) }

            pause!(true) if @pause && w.cmd.id.to_i === @pause

            next true
          end

          false
        end
      end

      if @queues.full?
        record_transaction_progress
        return
      end

      @@mutex.synchronize do
        unless @@run
          exit(@@exitstatus) if can_stop?
          record_transaction_progress
          return
        end
      end

      now = Time.now

      if @cmd_db.nil? || @cmd_db_created + (5 * 60) <= now
        @cmd_db.close if @cmd_db
        @cmd_db = Db.new
        @cmd_db_created = Time.now
      end

      begin
        do_commands(@cmd_db)
      rescue TransactionCheckError
        log(:warn, :daemon, 'Failed to check transactions, resetting database connection')
        @cmd_db.close
        @cmd_db = nil
        sleep(10)
      end
    end

    def check_commands?(db)
      update_rs = db.prepared(
        'SELECT update_time
        FROM information_schema.tables
        WHERE table_schema = ? AND table_name = ?',
        $CFG.get(:db, :name),
        'transactions'
      ).get

      # Sometimes, update_rs is nil, i.e. no row is returned. It's not clear
      # how this could happen, but handle it to avoid a crash.
      raise TransactionCheckError if update_rs.nil?

      @last_transaction_check = Time.now
      @last_transaction_check_monotonic = record_transaction_progress

      @skipped_transaction_checks ||= 0

      current_transaction_update = @last_transaction_update
      @last_transaction_update = update_rs['update_time']

      if current_transaction_update.nil? || @last_transaction_update.nil?
        true

      elsif @skipped_transaction_checks > (60 / $CFG.get(:vpsadmin, :check_interval))
        @skipped_transaction_checks = 0
        true

      elsif current_transaction_update >= update_rs['update_time']
        @skipped_transaction_checks += 1
        false

      else # rubocop:disable Lint/DuplicateBranch
        @skipped_transaction_checks = 0
        true
      end
    end

    def select_commands(db, limit = nil, per_queue: false)
      limit ||= @queues.total_limit

      db.union do |u|
        # Transactions for execution
        forward_groups = "FROM (
            (SELECT #{forward_projection('t1', per_queue)}, 1 AS depencency_success,
                    ch1.state AS chain_state, ch1.progress AS chain_progress,
                    ch1.size AS chain_size
            FROM transactions t1
            INNER JOIN transaction_chains ch1 ON ch1.id = t1.transaction_chain_id
            WHERE
                done = 0 AND node_id = #{$CFG.get(:vpsadmin, :node_id)}
                AND ch1.state = 1
                AND depends_on_id IS NULL
            GROUP BY transaction_chain_id, priority, t1.id)

            UNION ALL

            (SELECT #{forward_projection('t2', per_queue)}, d.status AS dependency_success,
                    ch2.state AS chain_state, ch2.progress AS chain_progress,
                    ch2.size AS chain_size
            FROM transactions t2
            INNER JOIN transactions d ON t2.depends_on_id = d.id
            INNER JOIN transaction_chains ch2 ON ch2.id = t2.transaction_chain_id
            WHERE
                t2.done = 0
                AND d.done = 1
                AND t2.node_id = #{$CFG.get(:vpsadmin, :node_id)}
                AND ch2.state = 1
                GROUP BY transaction_chain_id, priority, id)

            ORDER BY priority DESC, id ASC
          ) tmp
          GROUP BY transaction_chain_id, priority"

        if per_queue
          # The window ranks after GROUP BY, without another wide derived table
          # just to name the partition key. BINARY matches dispatch byte for byte.
          u.query(
            "SELECT * FROM (
              SELECT tmp.*, #{FORWARD_QUEUE_KEY} AS forward_queue_key,
              ROW_NUMBER() OVER (
                PARTITION BY #{FORWARD_QUEUE_KEY}
                ORDER BY priority DESC, id ASC
              ) AS forward_rank
              #{forward_groups}
            ) ranked_forward
            WHERE forward_rank <= #{limit} AND (forward_queue_key > 0 OR forward_rank = 1)
            ORDER BY priority DESC, id ASC"
          )
        else
          u.query(
            "SELECT * #{forward_groups}
            ORDER BY priority DESC, id ASC
            LIMIT #{limit}"
          )
        end

        # Transactions for rollback.
        # It is the same query, only transactions are in reverse order.
        u.query(
          "SELECT * FROM (
            (SELECT d.*,
                    ch2.state AS chain_state, ch2.progress AS chain_progress,
                    ch2.size AS chain_size, ch2.urgent_rollback AS chain_urgent_rollback
            FROM transactions t2
            INNER JOIN transactions d ON t2.depends_on_id = d.id
            INNER JOIN transaction_chains ch2 ON ch2.id = t2.transaction_chain_id
            WHERE
                t2.done = 2
                AND d.status IN (1,2)
                AND d.done = 1
                AND d.node_id = #{$CFG.get(:vpsadmin, :node_id)}
                AND ch2.state = 3)

            ORDER BY priority DESC, id DESC
          ) tmp
          GROUP BY transaction_chain_id, priority
          ORDER BY priority DESC, id DESC
          LIMIT #{limit}"
        )
      end
    end

    def forward_projection(table, per_queue)
      return "#{table}.*" unless per_queue

      columns = FORWARD_COLUMNS.map { |column| "#{table}.#{column}" }
      columns.concat(FORWARD_PAYLOAD_COLUMNS.map do |column|
        "UNHEX(SHA2(BINARY #{table}.#{column}, 256)) AS #{column}_digest"
      end).join(', ')
    end
    private :forward_projection

    # Only the transaction loop can report progress, after a successful poll or
    # an intentional skip. A responsive control thread must not hide a stall.
    def record_transaction_progress
      @last_transaction_progress_monotonic = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    end

    # Snapshot metadata without waiting for SQL, publisher gates or Bunny locks.
    def watchdog_status(verify_key: nil)
      snapshot = {
        pid: Process.pid,
        stopping: !run? && !paused?,
        start_monotonic: @start_monotonic,
        last_transaction_check_monotonic: @last_transaction_check_monotonic,
        last_transaction_progress_monotonic: @last_transaction_progress_monotonic,
        amqp: @amqp_watchdog.snapshot
      }
      now = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      initial_progress = WatchdogPolicy.initial_progress(verify_key, snapshot:)
      decision = WatchdogPolicy.decision(snapshot, now:, initial_progress:)
      key = decision[:key]
      snapshot.merge(watchdog_db: @watchdog_db_probe.snapshot(
        episode: key, request: !snapshot[:stopping] && !key.nil? && verify_key == key
      ))
    end

    def amqp_watchdog_debug
      @amqp_watchdog.debug
    end

    def do_commands(db)
      return unless run?

      lane_open = {}
      # Metadata cannot report a lane reopening. Only remember lane names;
      # their previously omitted rows never survive the poll.
      return unless check_commands?(db) || @omitted_forward_queues&.any? { |name| forward_lane_open?(name, lane_open) }

      rows = []
      select_commands(db, per_queue: true).each { |row| rows << row }
      rows.each { |row| check_poll_queue(row) }
      requested, omitted = precheck_forward_rows(rows, lane_open)
      payloads = load_forward_payloads(db, requested)
      @omitted_forward_queues = omitted
      @last_transaction_update = nil if payloads.size != requested.size

      rows.each do |row|
        break unless run?

        # Only the forward query adds a partition key. Rollback uses its own
        # lane regardless of the stored queue on the predecessor.
        if row.has_key?('forward_queue_key')
          if row['forward_queue_key'] == 0
            warn_unsupported_forward_queue(row)
            next
          end

          row = payloads[row['id']]
          next unless row
        end

        do_command(Command.new(row))
      end
    rescue TransactionCheckError
      @last_transaction_update = nil
      raise
    end

    def check_poll_queue(row)
      raise TransactionCheckError unless row.is_a?(Hash) && row['queue'].is_a?(String)
    end
    private :check_poll_queue

    def forward_lane_open?(name, lane_open)
      lane_open.fetch(name) do
        queue = @queues[name]
        lane_open[name] = queue.open? && queue.started?
      end
    end
    private :forward_lane_open?

    def precheck_forward_rows(rows, lane_open)
      requested = {}
      omitted = {}

      rows.each do |row|
        next unless row.has_key?('forward_queue_key')

        key = row['forward_queue_key']
        raise TransactionCheckError unless key.is_a?(Integer) && key.between?(0, FORWARD_QUEUES.size)
        next if key == 0

        id = row['id']
        chain_id = row['transaction_chain_id']
        raise TransactionCheckError unless positive_poll_id?(id) && positive_poll_id?(chain_id)

        name = FORWARD_QUEUES[key - 1]
        if !forward_lane_open?(name, lane_open)
          omitted[name] = true
        elsif !@queues.busy?(chain_id)
          raise TransactionCheckError if requested.has_key?(id)

          requested[id] = row
        end
      end

      [requested, omitted.keys]
    end
    private :precheck_forward_rows

    def positive_poll_id?(id)
      id.is_a?(Integer) && id > 0
    end
    private :positive_poll_id?

    def load_forward_payloads(db, requested)
      return {} if requested.empty?

      # The precheck is not admission. No lane or blocker lock spans this read,
      # and READ-COMMITTED can expose changes since the header statement.
      result = db.query(
        "SELECT t.*, IF(t.depends_on_id IS NULL, 1, d.status) AS depencency_success,
                ch.state AS chain_state, ch.progress AS chain_progress, ch.size AS chain_size
        FROM transactions t
        INNER JOIN transaction_chains ch ON ch.id = t.transaction_chain_id
        LEFT JOIN transactions d ON d.id = t.depends_on_id
        WHERE t.id IN (#{requested.keys.join(',')}) AND t.node_id = #{$CFG.get(:vpsadmin, :node_id)}
          AND t.done = 0 AND ch.state = 1 AND (t.depends_on_id IS NULL OR d.done = 1)"
      )
      raise TransactionCheckError unless result.valid?

      loaded = {}
      result.each do |row|
        check_poll_queue(row)
        id = row['id']
        raise TransactionCheckError unless positive_poll_id?(id) && requested.has_key?(id) && !loaded.has_key?(id)
        raise TransactionCheckError unless complete_forward_payload?(row)

        loaded[id] = row
      end

      # Keep only revalidated rows, and replay using the header order, not the
      # order returned by the PK lookup. Missing rows never get substituted.
      loaded.delete_if do |id, row|
        header = requested.fetch(id)
        next true unless same_forward_payload?(header, row)

        row['forward_queue_key'] = header['forward_queue_key']
        row['forward_rank'] = header['forward_rank']
        false
      end
    end
    private :load_forward_payloads

    def complete_forward_payload?(row)
      FORWARD_VALIDATION_COLUMNS.all? { |column| row.has_key?(column) } &&
        FORWARD_PAYLOAD_COLUMNS.all? { |column| row.has_key?(column) && (row[column].nil? || row[column].is_a?(String)) }
    end
    private :complete_forward_payload?

    def same_forward_payload?(header, row)
      key = header['forward_queue_key']
      queue = row['queue'].b
      return false unless queue == FORWARD_QUEUES[key - 1].to_s.b && queue == header['queue'].b

      return false unless FORWARD_VALIDATION_COLUMNS.all? do |column|
        column == 'queue' || (header.has_key?(column) && header[column] == row[column])
      end

      FORWARD_PAYLOAD_COLUMNS.all? do |column|
        value = row[column]
        digest = value.nil? ? nil : Digest::SHA256.digest(value)
        digest_key = "#{column}_digest"
        header.has_key?(digest_key) && header[digest_key] == digest
      end
    end
    private :same_forward_payload?

    def warn_unsupported_forward_queue(row)
      now = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      return if @last_unsupported_forward_queue_warning && now - @last_unsupported_forward_queue_warning < 60

      @last_unsupported_forward_queue_warning = now
      name = row['queue'].byteslice(0, 120).unpack1('H*')
      log(
        :warn, :daemon,
        "Unsupported forward queue (hex=#{name}) for transaction #{row['id'].to_i}, " \
        "chain #{row['transaction_chain_id'].to_i}; work left pending"
      )
    end
    private :warn_unsupported_forward_queue

    def do_command(cmd)
      wid = cmd.worker_id

      threads = $CFG.get(:vpsadmin, :threads)
      urgent = $CFG.get(:vpsadmin, :urgent_threads)

      if chain_blocked?(cmd.chain_id) \
         && cmd.current_chain_direction != :rollback
        log(:debug, cmd, 'Transaction is blocked - waiting for child process to finish')
        return
      end

      return unless @queues.execute(cmd)

      @cmd_counter += 1
    end

    def run_threads
      run_thread_unless_runs(:queues_prune) do
        loop do
          n = 0

          db = Db.new
          n = @queues.prune_reservations(db)
          db.close

          log(:info, :queues, "Released #{n} slot reservations") if n > 0

          sleep($CFG.get(:vpsadmin, :queues_reservation_prune_interval))
        end
      end

      run_thread_unless_runs(:status) do
        loop do
          log(:info, :regular, 'Update status')

          @node_status.update

          sleep($CFG.get(:vpsadmin, :status_interval))
        end
      end

      run_thread_unless_runs(:pool_status) do
        loop do
          @pool_status.update if $CFG.get(:storage, :pool_status)
          sleep($CFG.get(:storage, :pool_interval))
        end
      end

      run_thread_unless_runs(:vps_status) do
        if $CFG.get(:vpsadmin, :update_vps_status) && $CFG.get(:vpsadmin, :type) == :node
          @ct_top = CtTop.new
          @ct_top.monitor($CFG.get(:vpsadmin, :vps_status_interval)) do |sample|
            @vps_status.update(sample)
          end

        else
          @ct_top.stop if @ct_top
          @ct_top = nil
        end
      end

      run_thread_unless_runs(:vps_monitor) do
        if $CFG.get(:vpsadmin, :update_vps_status)
          @ct_monitor = CtMonitor.new
          @ct_monitor.start

        else
          @ct_monitor.stop if @ct_monitor
          @ct_monitor = nil
        end
      end
    end

    def run_thread_unless_runs(name, &)
      return unless !@threads[name] || !@threads[name].alive?

      @threads[name] = Thread.new(&)
    end

    def update_all
      @node_status.update

      @pool_status.update if $CFG.get(:storage, :pool_status)

      if $CFG.get(:vpsadmin, :update_vps_status)
        # TODO
        # @vps_status.update
      end

      return unless $CFG.get(:storage, :update_status)

      @storage_status.update
    end

    def refresh_pools
      @node.refresh_pools
      @pool_status.reload_pools
    end

    def pause(t = true)
      pause!(t)
    end

    def pause!(t = true)
      @pause = t

      return unless @pause === true

      @@mutex.synchronize do
        @@run = false
      end
    end

    def resume
      @@mutex.synchronize do
        @@run = true
        @pause = nil
        @last_transaction_update = nil
      end
    end

    def initialized?
      @init
    end

    def run?
      @@mutex.synchronize { @@run }
    end

    def paused?
      @pause
    end

    def can_stop?
      !@pause && @queues.empty? && @blockers_mutex.synchronize { @chain_blockers.empty? }
    end

    def exitstatus
      @@exitstatus
    end

    def chain_blocked?(chain_id)
      @blockers_mutex.synchronize do
        @chain_blockers.has_key?(chain_id)
      end
    end

    def block_chain(chain_id, pid)
      @blockers_mutex.synchronize do
        @chain_blockers[chain_id] ||= []
        @chain_blockers[chain_id] << pid

        Thread.new do
          log(:debug, :daemon, "Chain #{chain_id} is waiting for subprocess #{pid} to finish")
          Process.wait(pid)
          subprocess_finished(chain_id, pid)
        end
      end
    end

    def chain_blockers
      @blockers_mutex.synchronize do
        yield(@chain_blockers)
      end
    end

    def subprocess_finished(chain_id, pid)
      @blockers_mutex.synchronize do
        log(:debug, :daemon, "Subprocess #{pid} of chain #{chain_id} finished")
        @chain_blockers[chain_id].delete(pid)
        @chain_blockers.delete(chain_id) if @chain_blockers[chain_id].empty?
      end
    end
  end
end
