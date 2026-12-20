# frozen_string_literal: true

require 'spec_helper'
require 'time'
require 'nodectld/command'
require 'nodectld/confirmations'
require 'nodectld/daemon'
require 'nodectld/remote_control'
require 'nodectld/remote_commands/base'
require 'nodectld/remote_commands/get'
require 'nodectld/transaction_verifier'
require 'nodectld/worker'

RSpec.describe NodeCtld::Daemon do
  let(:queue_limit) { 50 }
  let(:daemon) do
    described_class.allocate.tap do |d|
      d.instance_variable_set(
        :@queues,
        instance_double(NodeCtld::Queues, total_limit: queue_limit)
      )
      d.instance_variable_set(:@cmd_counter, 0)
    end
  end

  after do
    daemon.resume
  end

  describe '#watchdog_status' do
    let(:metadata) { instance_double(NodeCtld::AmqpWatchdog) }
    let(:probe) { instance_double(NodeCtld::WatchdogDbProbe) }
    let(:amqp) { { episode: 1, started_at: 100.0, settling_until: nil } }

    before do
      daemon.instance_variable_set(:@start_monotonic, 91.0)
      daemon.instance_variable_set(:@last_transaction_progress_monotonic, 100.0)
      daemon.instance_variable_set(:@amqp_watchdog, metadata)
      daemon.instance_variable_set(:@watchdog_db_probe, probe)
      allow(Process).to receive(:clock_gettime).with(Process::CLOCK_MONOTONIC).and_return(1000.0)
      allow(metadata).to receive(:snapshot).and_return(amqp)
      allow(probe).to receive(:snapshot).and_return(state: :pending)
    end

    it 'keeps normal and nil verification reads free of SQL scheduling' do
      result = daemon.watchdog_status
      expect(result).to include(pid: Process.pid, start_monotonic: 91.0, watchdog_db: { state: :pending })
      daemon.watchdog_status(verify_key: nil)
      expect(probe).to have_received(:snapshot).with(episode: [Process.pid, 91.0, 100.0, [1, 100.0]], request: false).twice
    end

    it 'requests one independent read for the complete live decision key' do
      key = [Process.pid, 91.0, 100.0, [1, 100.0]]
      daemon.watchdog_status(verify_key: key)
      expect(probe).to have_received(:snapshot).with(episode: key, request: true)
    end

    it 'does not schedule SQL during explicit stop, while pause retains ordinary decisions' do
      allow(daemon).to receive_messages(run?: false, paused?: false)
      key = [Process.pid, 91.0, 100.0, [1, 100.0]]
      expect(daemon.watchdog_status(verify_key: key)).to include(stopping: true)
      expect(probe).to have_received(:snapshot).with(episode: key, request: false)
      allow(daemon).to receive(:paused?).and_return(true)
      expect(daemon.watchdog_status(verify_key: key)).to include(stopping: false)
      expect(probe).to have_received(:snapshot).with(episode: key, request: true)
    end

    it 'handles transaction-only failure without an AMQP episode' do
      amqp.merge!(episode: nil, started_at: nil)
      key = [Process.pid, 91.0, 100.0, nil]
      daemon.watchdog_status(verify_key: key)
      expect(probe).to have_received(:snapshot).with(episode: key, request: true)
    end

    it 'refuses a stale key after progress, AMQP recovery or incarnation change' do
      key = [Process.pid, 91.0, 100.0, [1, 100.0]]
      daemon.instance_variable_set(:@last_transaction_progress_monotonic, 999.0)
      daemon.watchdog_status(verify_key: key)
      expect(probe).to have_received(:snapshot).with(episode: [Process.pid, 91.0, nil, [1, 100.0]], request: false)
      amqp.merge!(episode: nil, started_at: nil)
      daemon.watchdog_status(verify_key: key)
      expect(probe).to have_received(:snapshot).with(episode: nil, request: false)
    end

    it 'validates the wrapper fork sentinel only before any real progress' do
      daemon.instance_variable_set(:@last_transaction_progress_monotonic, nil)
      key = [Process.pid, 91.0, ['initial', 90.0], [1, 100.0]]
      daemon.watchdog_status(verify_key: key)
      expect(probe).to have_received(:snapshot).with(episode: key, request: true)
      daemon.instance_variable_set(:@last_transaction_check_monotonic, 100.0)
      daemon.watchdog_status(verify_key: key)
      expect(probe).to have_received(:snapshot).with(episode: [Process.pid, 91.0, 100.0, [1, 100.0]], request: false)
    end
  end

  def selected_ids(limit = nil, per_queue: false)
    selected_rows(limit, per_queue:).map { |row| row['id'].to_i }
  end

  def selected_rows(limit = nil, per_queue: false)
    rows = []

    daemon.select_commands(shared_db, limit, per_queue:).each { |row| rows << row }

    rows
  end

  def insert_poll_transaction(queue:, priority:, chain_id: nil, handle: NodeCtldSpec::TestHandles::OK, **attrs)
    insert_transaction(transaction_chain_id: chain_id || insert_chain, handle:, queue:, priority:, **attrs)
  end

  def insert_node(name:, ip_addr:)
    sql_insert('nodes', {
      name: name,
      location_id: NodeCtldSpec::BaselineSeed.ids.fetch(:location_id),
      ip_addr: ip_addr,
      max_vps: 10,
      max_tx: 235_929_600,
      max_rx: 235_929_600,
      maintenance_lock: 0,
      cpus: 4,
      total_memory: 4096,
      total_swap: 1024,
      role: 0,
      hypervisor_type: 1,
      active: 1
    })
  end

  it 'selects root queued transactions for the current node' do
    chain_id = insert_chain(state: NodeCtldSpec::TxState::CHAIN_QUEUED)
    tx_id = insert_transaction(
      transaction_chain_id: chain_id,
      handle: NodeCtldSpec::TestHandles::OK
    )

    expect(selected_ids).to include(tx_id)
  end

  it 'selects dependency-satisfied follower transactions' do
    chain_a = insert_chain(state: NodeCtldSpec::TxState::CHAIN_QUEUED, size: 2, progress: 0)
    root_a = insert_transaction(
      transaction_chain_id: chain_a,
      handle: NodeCtldSpec::TestHandles::OK,
      priority: 5
    )
    follower_a = insert_transaction(
      transaction_chain_id: chain_a,
      handle: NodeCtldSpec::TestHandles::OK,
      depends_on_id: root_a,
      priority: 5
    )
    chain_b = insert_chain(state: NodeCtldSpec::TxState::CHAIN_QUEUED, size: 2, progress: 1)
    root_b = insert_transaction(
      transaction_chain_id: chain_b,
      handle: NodeCtldSpec::TestHandles::OK,
      priority: 10,
      done: NodeCtldSpec::TxState::TX_DONE_DONE,
      status: NodeCtldSpec::TxState::TX_STATUS_OK
    )
    follower_b = insert_transaction(
      transaction_chain_id: chain_b,
      handle: NodeCtldSpec::TestHandles::OK,
      depends_on_id: root_b,
      priority: 10
    )

    ids = selected_ids

    expect(ids).to include(root_a, follower_b)
    expect(ids).not_to include(follower_a, root_b)
  end

  it 'does not select waiting followers when their predecessor is still waiting' do
    chain_id = insert_chain(state: NodeCtldSpec::TxState::CHAIN_QUEUED, size: 2, progress: 0)
    root_id = insert_transaction(
      transaction_chain_id: chain_id,
      handle: NodeCtldSpec::TestHandles::OK
    )
    follower_id = insert_transaction(
      transaction_chain_id: chain_id,
      handle: NodeCtldSpec::TestHandles::OK,
      depends_on_id: root_id
    )

    ids = selected_ids

    expect(ids).to include(root_id)
    expect(ids).not_to include(follower_id)
  end

  it 'orders selected execute transactions by priority descending' do
    high_chain = insert_chain(state: NodeCtldSpec::TxState::CHAIN_QUEUED)
    low_chain = insert_chain(state: NodeCtldSpec::TxState::CHAIN_QUEUED)
    low_tx = insert_transaction(
      transaction_chain_id: low_chain,
      handle: NodeCtldSpec::TestHandles::OK,
      priority: 1
    )
    high_tx = insert_transaction(
      transaction_chain_id: high_chain,
      handle: NodeCtldSpec::TestHandles::OK,
      priority: 10
    )

    expect(selected_ids.first(2)).to eq([high_tx, low_tx])
  end

  it 'filters selection by the configured current node id' do
    other_node_id = insert_node(name: 'spec-node-b', ip_addr: '192.0.2.102')
    local_chain = insert_chain(state: NodeCtldSpec::TxState::CHAIN_QUEUED)
    other_chain = insert_chain(state: NodeCtldSpec::TxState::CHAIN_QUEUED)
    local_tx = insert_transaction(
      transaction_chain_id: local_chain,
      handle: NodeCtldSpec::TestHandles::OK
    )
    other_tx = insert_transaction(
      transaction_chain_id: other_chain,
      handle: NodeCtldSpec::TestHandles::OK,
      node_id: other_node_id
    )

    ids = selected_ids

    expect(ids).to include(local_tx)
    expect(ids).not_to include(other_tx)
  end

  it 'returns rollback predecessor rows in reverse order' do
    chain_a = insert_chain(state: NodeCtldSpec::TxState::CHAIN_ROLLBACKING, size: 2, progress: 0)
    rollback_a1 = insert_transaction(
      transaction_chain_id: chain_a,
      handle: NodeCtldSpec::TestHandles::OK,
      done: NodeCtldSpec::TxState::TX_DONE_DONE,
      status: NodeCtldSpec::TxState::TX_STATUS_OK
    )
    insert_transaction(
      transaction_chain_id: chain_a,
      handle: NodeCtldSpec::TestHandles::OK,
      depends_on_id: rollback_a1,
      done: NodeCtldSpec::TxState::TX_DONE_ROLLED_BACK,
      status: NodeCtldSpec::TxState::TX_STATUS_OK
    )

    chain_b = insert_chain(state: NodeCtldSpec::TxState::CHAIN_ROLLBACKING, size: 2, progress: 0)
    rollback_b1 = insert_transaction(
      transaction_chain_id: chain_b,
      handle: NodeCtldSpec::TestHandles::OK,
      done: NodeCtldSpec::TxState::TX_DONE_DONE,
      status: NodeCtldSpec::TxState::TX_STATUS_OK
    )
    insert_transaction(
      transaction_chain_id: chain_b,
      handle: NodeCtldSpec::TestHandles::OK,
      depends_on_id: rollback_b1,
      done: NodeCtldSpec::TxState::TX_DONE_ROLLED_BACK,
      status: NodeCtldSpec::TxState::TX_STATUS_OK
    )

    expect(selected_ids).to eq([rollback_b1, rollback_a1])
  end

  it 'respects the selection limit' do
    ids = 3.times.map do
      chain_id = insert_chain(state: NodeCtldSpec::TxState::CHAIN_QUEUED)
      insert_transaction(
        transaction_chain_id: chain_id,
        handle: NodeCtldSpec::TestHandles::OK
      )
    end

    expect(selected_ids(2)).to eq(ids.first(2))
  end

  describe 'worker poll windows' do
    let(:queue_limit) { 2 }
    let(:available_lane) { instance_double(NodeCtld::TransactionQueue, open?: true, started?: true) }

    before do
      daemon.resume
      allow(daemon).to receive(:check_commands?).with(shared_db).and_return(true)
      allow(daemon.queues).to receive_messages('[]': available_lane, busy?: false)
    end

    def polled_commands
      commands = []
      allow(daemon).to receive(:do_command) { |cmd| commands << cmd }
      daemon.do_commands(shared_db)
      commands
    end

    def polled_ids
      polled_commands.map { |cmd| cmd.id.to_i }
    end

    def interpose_payload_query(before_read: nil)
      allow(shared_db).to receive(:query).and_wrap_original do |query, sql|
        next query.call(sql) unless sql.start_with?('SELECT t.*, IF(t.depends_on_id IS NULL')

        before_read&.call
        result = query.call(sql)
        if block_given?
          rows = []
          result.each { |row| rows << row }
          NodeCtldSpec::MaterializedResult.new(yield(rows))
        else
          result
        end
      end
    end

    def use_constant_poll_timestamp
      allow(daemon).to receive(:check_commands?).with(shared_db).and_call_original
      allow(shared_db).to receive(:prepared).with(/SELECT update_time/, anything, 'transactions')
                                            .and_return(NodeCtldSpec::MaterializedResult.new([{ 'update_time' => Time.at(123) }]))
    end

    def insert_rollback_predecessor(queue:, priority: 10, urgent: 0)
      chain = insert_chain(state: NodeCtldSpec::TxState::CHAIN_ROLLBACKING, size: 2, urgent_rollback: 1)
      predecessor = insert_poll_transaction(queue:, priority:, chain_id: chain, urgent:,
                                            done: NodeCtldSpec::TxState::TX_DONE_DONE,
                                            status: NodeCtldSpec::TxState::TX_STATUS_OK)
      insert_poll_transaction(queue: 'storage', priority:, chain_id: chain, depends_on_id: predecessor,
                              done: NodeCtldSpec::TxState::TX_DONE_ROLLED_BACK)
      predecessor
    end

    [%w[general storage], %w[storage general], %w[zfs_destroy storage], %w[storage zfs_destroy]].each do |hot, other|
      it "keeps lower-priority #{other} visible behind a #{hot} backlog" do
        leaders = Array.new(3) { insert_poll_transaction(queue: hot, priority: 12) }
        others = Array.new(2) { insert_poll_transaction(queue: other, priority: 10) }

        expect(polled_ids).to eq(leaders.first(2) + others)
      end
    end

    it 'orders the combined windows by priority and ID, not queue registry order' do
      front = insert_poll_transaction(queue: 'general', priority: 12)
      other = insert_poll_transaction(queue: 'storage', priority: 10)
      tied = Array.new(3) { insert_poll_transaction(queue: 'general', priority: 10) }
      more_other = Array.new(2) { insert_poll_transaction(queue: 'storage', priority: 10) }

      expect(polled_ids).to eq([front, other, tied.first, more_other.first])
    end

    it 'uses two selection statements and one batch only for a nonempty payload set, sampling L once per poll' do
      queues = NodeCtld::Queues::QUEUES - [:rollback]
      rounds = Array.new(3) do
        queues.reverse.map { |queue| insert_poll_transaction(queue: queue.to_s, priority: 10) }
      end
      allow(shared_db).to receive(:query).and_call_original
      allow(daemon.queues).to receive(:total_limit).and_return(2, 1, 0)

      expect(polled_ids).to eq(rounds.first(2).flatten)
      expect(shared_db).to have_received(:query).exactly(3).times
      expect(polled_ids).to eq(rounds.first)
      expect(shared_db).to have_received(:query).exactly(6).times
      expect(polled_ids).to eq([])
      expect(shared_db).to have_received(:query).exactly(8).times
      expect(daemon.queues).to have_received(:total_limit).exactly(3).times
    end

    it 'returns narrow forward headers with NULL, empty and byte digests but full rollback and diagnostic rows' do
      id = insert_poll_transaction(queue: 'general', priority: 20, input: "é\x00\r\n", signature: '')
      reverse = insert_rollback_predecessor(queue: 'storage')

      header, rollback = selected_rows(per_queue: true)
      expect(header).to include(
        'id' => id, 'depencency_success' => 1, 'forward_rank' => 1,
        'input_digest' => Digest::SHA256.digest("é\x00\r\n"),
        'signature_digest' => Digest::SHA256.digest(''), 'output_digest' => nil
      )
      expect(header.keys).not_to include(*%w[input signature output])
      expect(rollback).to include('id' => reverse, 'signature' => nil, 'output' => nil)
      expect(rollback.keys).not_to include('forward_queue_key', 'input_digest')
      expect(selected_rows.first).to include('id' => id, 'input' => "é\x00\r\n", 'signature' => '', 'output' => nil)
    end

    it 'replays the selected order from complete fresh rows even when the batch result is reversed' do
      first = insert_poll_transaction(queue: 'storage', priority: 30, input: "{\r\n}")
      second = insert_poll_transaction(queue: 'general', priority: 20)
      reverse = insert_rollback_predecessor(queue: 'storage')
      interpose_payload_query(&:reverse)

      commands = polled_commands
      expect(commands.map(&:id)).to eq([first, second, reverse])
      expect(commands.first.trans).to include('input' => "{\r\n}", 'signature' => nil, 'output' => nil, 'forward_rank' => 1)
      expect(commands.first.trans.keys).not_to include(*%w[input_digest signature_digest output_digest])
    end

    it 'excludes paused and already busy forward rows without touching unsupported or rollback lanes' do
      paused = instance_double(NodeCtld::TransactionQueue, open?: false)
      allow(daemon.queues).to receive(:[]).with(:storage).and_return(paused)
      allow(daemon.queues).to receive(:busy?).with(kind_of(Integer)).and_return(true)
      2.times { insert_poll_transaction(queue: 'storage', priority: 30) }
      insert_poll_transaction(queue: 'future', priority: 25)
      insert_poll_transaction(queue: 'general', priority: 20)
      rollback = insert_rollback_predecessor(queue: 'future')
      allow(daemon).to receive(:log)
      allow(shared_db).to receive(:query).and_call_original
      allow(NodeCtld::Command).to receive(:new).and_call_original

      expect(polled_ids).to eq([rollback])
      expect(shared_db).to have_received(:query).twice
      expect(paused).to have_received(:open?).once
      expect(daemon.queues).to have_received(:busy?).once
      expect(daemon.queues).to have_received(:[]).with(:storage).once
      expect(daemon.queues).to have_received(:[]).with(:general).once
      expect(daemon.queues).to have_received(:[]).twice
      expect(NodeCtld::Command).to have_received(:new).once
    end

    %i[open? started?].each do |gate|
      it "reselects on #{gate} becoming true without a metadata change or reselection while gated" do
        lane = instance_double(NodeCtld::TransactionQueue, open?: true, started?: true)
        allow(lane).to receive(gate).and_return(false, false, true)
        allow(daemon.queues).to receive(:[]).with(:storage).and_return(lane)
        allow(daemon).to receive(:select_commands).and_call_original
        use_constant_poll_timestamp
        id = insert_poll_transaction(queue: 'storage', priority: 20)

        expect(polled_ids).to be_empty
        expect(polled_ids).to be_empty
        expect(daemon).to have_received(:select_commands).once
        expect(polled_ids).to eq([id])
        expect(polled_ids).to be_empty
        expect(daemon).to have_received(:select_commands).twice
        expect(daemon).to have_received(:check_commands?).with(shared_db).exactly(4).times
        expect(lane).to have_received(gate).exactly(3).times
      end
    end

    it 'retains the normal forced cadence if the omitted lane stays paused' do
      lane = instance_double(NodeCtld::TransactionQueue, open?: false)
      allow(daemon.queues).to receive(:[]).with(:storage).and_return(lane)
      allow(daemon).to receive(:select_commands).and_call_original
      use_constant_poll_timestamp
      insert_poll_transaction(queue: 'storage', priority: 20)

      expect(polled_ids).to be_empty
      expect(polled_ids).to be_empty
      expect(daemon).to have_received(:select_commands).once
      daemon.instance_variable_set(:@skipped_transaction_checks, (60 / $CFG.get(:vpsadmin, :check_interval)) + 1)
      expect(polled_ids).to be_empty
      expect(daemon).to have_received(:select_commands).twice
    end

    {
      'deleted' => [:transaction, nil],
      'chain state' => [:chain, { state: NodeCtldSpec::TxState::CHAIN_DONE }],
      'chain progress' => [:chain, { progress: 0 }],
      'chain size' => [:chain, { size: 3 }],
      'predecessor readiness' => [:predecessor, { done: NodeCtldSpec::TxState::TX_DONE_WAITING }],
      'predecessor result' => [:predecessor, { status: NodeCtldSpec::TxState::TX_STATUS_WARNING }],
      'queue bytes' => [:transaction, { queue: 'STORAGE' }],
      'priority' => [:transaction, { priority: 19 }],
      'urgency' => [:transaction, { urgent: 1 }],
      'node' => %i[transaction other_node],
      'signed option' => [:transaction, { reversible: NodeCtldSpec::TxState::TX_NOT_REVERSIBLE }],
      'input only' => [:transaction, { input: "{\r\n}" }],
      'signature only' => [:transaction, { signature: '' }],
      'output only' => [:transaction, { output: '' }]
    }.each do |change, (target, attrs)|
      it "does not dispatch after a real #{change} change between reads, and resamples next poll" do
        chain = insert_chain(size: 2, progress: 1)
        parent = insert_poll_transaction(queue: 'general', priority: 10, chain_id: chain,
                                         done: NodeCtldSpec::TxState::TX_DONE_DONE,
                                         status: NodeCtldSpec::TxState::TX_STATUS_OK)
        changed = insert_poll_transaction(queue: 'storage', priority: 20, chain_id: chain, depends_on_id: parent)
        stable = insert_poll_transaction(queue: 'general', priority: 10)
        reverse = insert_rollback_predecessor(queue: 'storage')
        use_constant_poll_timestamp
        allow(daemon).to receive(:select_commands).and_call_original
        mutate = lambda do
          case target
          when :chain then sql_update('transaction_chains', attrs, 'id = ?', chain)
          when :predecessor then sql_update('transactions', attrs, 'id = ?', parent)
          else
            if attrs.nil?
              sql_rows('DELETE FROM transactions WHERE id = ?', changed)
            elsif attrs == :other_node
              node = insert_node(name: 'drift-node', ip_addr: '192.0.2.104')
              sql_update('transactions', { node_id: node }, 'id = ?', changed)
            else
              sql_update('transactions', attrs, 'id = ?', changed)
            end
          end
        end
        interpose_payload_query(before_read: lambda {
          mutate&.call
          mutate = nil
        })

        expect(polled_ids).to eq([stable, reverse])
        expect(sql_value('SELECT done FROM transactions WHERE id = ?', changed)).to eq(attrs ? 0 : nil)
        polled_ids
        expect(daemon).to have_received(:select_commands).twice
      end
    end

    {
      'duplicate' => ->(row) { row },
      'unrequested' => ->(row) { row.merge('id' => row['id'] + 100_000) },
      'noninteger' => ->(row) { row.merge('id' => row['id'].to_s) },
      'missing column' => ->(row) { row.except('output') },
      'nil queue' => ->(row) { row.merge('queue' => nil) }
    }.each do |defect, corrupt|
      it "raises before any warning or dispatch for a late #{defect} payload row" do
        insert_poll_transaction(queue: 'future', priority: 30)
        insert_poll_transaction(queue: 'general', priority: 20)
        insert_rollback_predecessor(queue: 'general')
        interpose_payload_query { |rows| rows + [corrupt.call(rows.first)] }
        allow(NodeCtld::Command).to receive(:new)
        allow(daemon).to receive(:do_command)
        allow(daemon).to receive(:log)
        use_constant_poll_timestamp

        expect { daemon.do_commands(shared_db) }.to raise_error(NodeCtld::TransactionCheckError)
        expect(NodeCtld::Command).not_to have_received(:new)
        expect(daemon).not_to have_received(:do_command)
        expect(daemon).not_to have_received(:log)
        expect(daemon.check_commands?(shared_db)).to be(true)
      end
    end

    it 'rejects a malformed requested ID before issuing a batch or replaying rollback' do
      id = insert_poll_transaction(queue: 'general', priority: 20)
      insert_rollback_predecessor(queue: 'general')
      rows = selected_rows(per_queue: true)
      rows.first['id'] = id.to_s
      allow(daemon).to receive(:select_commands).with(shared_db, per_queue: true).and_return(rows)
      allow(shared_db).to receive(:query).and_call_original
      allow(daemon).to receive(:do_command)

      expect { daemon.do_commands(shared_db) }.to raise_error(NodeCtld::TransactionCheckError)
      expect(shared_db).not_to have_received(:query)
      expect(daemon).not_to have_received(:do_command)
    end

    it 'keeps live admission authoritative for blocked, busy, gated, semaphore-rejected, urgent and reserved rows' do
      $CFG.patch(vpsadmin: { queues: { storage: { threads: 1, urgent: 1 }, zfs_send: { threads: 1, urgent: 0 } } })
      semaphore_threads = []
      allow(NodeCtld::TransactionQueue::Semaphore).to receive(:new).and_wrap_original do |build, size|
        build.call(size).tap do |sem|
          allow(sem).to receive(:start).and_wrap_original do |start|
            start.call.tap { |thread| semaphore_threads << thread }
          end
        end
      end
      daemon.instance_variable_set(:@start_time, Time.now - 10)
      queues = NodeCtld::Queues.new(daemon)
      daemon.instance_variable_set(:@queues, queues)
      allow(queues).to receive(:total_limit).and_return(20)
      busy_chain = insert_chain(size: 2)
      existing = instance_double(NodeCtld::Command, chain_id: busy_chain, current_chain_direction: :execute,
                                                    urgent?: false, queue: :network, id: -1)
      started = []
      allow(NodeCtld::Worker).to receive(:new) do |command|
        started << command.id
        instance_double(NodeCtld::Worker, cmd: command)
      end
      expect(queues.execute(existing)).to be_truthy
      started.clear
      insert_poll_transaction(queue: 'storage', priority: 60, chain_id: busy_chain)
      blocked_chain = insert_chain
      blocked = insert_poll_transaction(queue: 'storage', priority: 50, chain_id: blocked_chain)
      gated = insert_poll_transaction(queue: 'vps', priority: 40)
      refused = insert_poll_transaction(queue: 'storage', priority: 35)
      ordinary = insert_poll_transaction(queue: 'storage', priority: 30)
      urgent = insert_poll_transaction(queue: 'storage', priority: 20, urgent: 1)
      reservation = insert_chain
      reserved = insert_poll_transaction(queue: 'zfs_send', priority: 10, chain_id: reservation)
      rollback = insert_rollback_predecessor(queue: 'future-rollback')
      rollback_chain = sql_value('SELECT transaction_chain_id FROM transactions WHERE id = ?', rollback)
      expect(queues[:zfs_send].reserve(reservation)).to be(true)
      allow(daemon).to receive(:chain_blocked?) { |id| [blocked_chain, rollback_chain].include?(id) }
      storage_sem = queues[:storage].instance_variable_get(:@sem)
      refuse_next = true
      allow(storage_sem).to receive(:down_now).and_wrap_original do |down|
        if refuse_next
          refuse_next = false
          raise ThreadError, 'fixture semaphore refusal'
        end

        down.call
      end
      interpose_payload_query(before_read: -> { queues[:vps].pause })

      daemon.do_commands(shared_db)

      expect(started).to eq([ordinary, urgent, reserved, rollback])
      expect(daemon.instance_variable_get(:@cmd_counter)).to eq(4)
      expect(storage_sem).to have_received(:down_now).twice
      expect(queues[:zfs_send].reservations).to eq([reservation])
      expect(shared_db).to have_received(:query).with(/t\.id IN \(#{[blocked, gated, refused, ordinary, urgent, reserved].join(',')}\)/).once
    ensure
      semaphore_threads&.each { |thread| thread.kill.join }
    end

    it 'continues to execute valid signed and unsigned rows and persists an unchanged invalid signature error' do
      ids = %i[valid unsigned invalid].map do |signature_kind|
        chain = insert_chain
        payload, signature = NodeCtldSpec::SigningHelpers.signed_input(
          chain_id: chain, depends_on_id: nil, handle: NodeCtldSpec::TestHandles::OK,
          node_id: NodeCtldSpec::BaselineSeed.ids.fetch(:node_id), reversible: NodeCtldSpec::TxState::TX_REVERSIBLE
        )
        payload = "#{payload}\n" if signature_kind == :invalid
        insert_poll_transaction(queue: signature_kind == :unsigned ? 'general' : 'storage', priority: 10,
                                chain_id: chain, input: payload, signature: signature_kind == :unsigned ? nil : signature)
      end
      commands = polled_commands

      expect(commands.map(&:id)).to eq(ids)
      commands.each do |command|
        command.execute
        command.save(shared_db)
      end
      expect(ids.first(2).map { |id| sql_value('SELECT status FROM transactions WHERE id = ?', id) }).to eq([1, 1])
      expect(transaction_output(ids.last).fetch('execute')).to include('status' => 'failed', 'error' => 'Invalid signature')
      expect(sql_value('SELECT done FROM transactions WHERE id = ?', ids.last)).to eq(2)
    end

    it 'stops replay before constructing the next command if the daemon pauses mid-batch' do
      first = insert_poll_transaction(queue: 'storage', priority: 30)
      insert_poll_transaction(queue: 'general', priority: 20)
      insert_rollback_predecessor(queue: 'storage')
      started = []
      allow(NodeCtld::Command).to receive(:new).and_call_original
      allow(daemon).to receive(:do_command) do |command|
        started << command.id
        daemon.pause(true)
      end

      daemon.do_commands(shared_db)

      expect(started).to eq([first])
      expect(NodeCtld::Command).to have_received(:new).once
    end

    it 'preserves diagnostic limits, fields and filtering after the limits without refill' do
      active = insert_poll_transaction(queue: 'general', priority: 30)
      chain = insert_chain
      invalid = insert_poll_transaction(queue: 'GENERAL', priority: 20, chain_id: chain, urgent: 1, input: '{}')
      later = insert_poll_transaction(queue: 'storage', priority: 10)
      reverse = Array.new(3) { insert_rollback_predecessor(queue: 'general') }.reverse
      allow(NodeCtld::Db).to receive(:new).and_return(shared_db)
      allow(daemon.queues).to receive(:has_transaction?) { |id| id == active }

      [nil, 3].each do |limit|
        result = NodeCtld::RemoteCommands::Get.new({ resource: 'queue', limit: }, daemon).exec
        rows = result.fetch(:output).fetch(:queue)
        forward = limit ? [invalid, later] : [invalid]
        expect(result[:ret]).to eq(:ok)
        expect(rows.map { |row| row.fetch(:id) }).to eq(forward + reverse.first(limit || 2))
        expect(rows.first).to match({
          id: invalid, chain:, state: NodeCtldSpec::TxState::CHAIN_QUEUED,
          type: NodeCtldSpec::TestHandles::OK, time: kind_of(Integer), m_id: 0, vps_id: 0,
          depends_on: 0, urgent: true, priority: 20, params: '{}'
        })
      end
    end

    it 'samples unsupported names by priority and ID, leaves them untouched and throttles across names' do
      chain = insert_chain
      name = "future\nqueue"
      earlier = insert_poll_transaction(queue: 'earlier-low', priority: 19)
      sample = insert_poll_transaction(queue: name, priority: 20, chain_id: chain)
      invalid_names = ['ZFS_DESTROY', 'storage ', '', 'rollback'] + (1..12).map { |i| "future-#{i}" }
      invalid = [earlier, sample] + invalid_names.map do |queue|
        insert_poll_transaction(queue:, priority: 20)
      end
      forward = %w[storage zfs_destroy].flat_map do |queue|
        Array.new(3) { insert_poll_transaction(queue:, priority: 10) }.first(2)
      end
      reverse = insert_rollback_predecessor(queue: 'future-rollback')
      before = sql_rows("SELECT * FROM transactions WHERE id IN (#{invalid.join(',')}) ORDER BY id")
      expect(selected_ids(per_queue: true)).to eq([sample] + forward + [reverse])

      allow(NodeCtld::Command).to receive(:new).and_call_original
      allow(daemon).to receive(:log)
      allow(Process).to receive(:clock_gettime).with(Process::CLOCK_MONOTONIC).and_return(100.0, 159.0, 160.0)
      expect(polled_ids).to eq(forward + [reverse])

      new_chain = insert_chain
      new_sample = insert_poll_transaction(queue: 'next', priority: 21, chain_id: new_chain)
      expect(polled_ids).to eq(forward + [reverse])
      expect(daemon).to have_received(:log).with(:warn, :daemon, anything).once
      expect(polled_ids).to eq(forward + [reverse])

      expect(NodeCtld::Command).to have_received(:new).exactly(3 * (forward.length + 1)).times
      expect(daemon).to have_received(:log).with(
        :warn, :daemon,
        "Unsupported forward queue (hex=#{name.unpack1('H*')}) for transaction #{sample}, chain #{chain}; work left pending"
      ).once
      expect(daemon).to have_received(:log).with(
        :warn, :daemon,
        "Unsupported forward queue (hex=6e657874) for transaction #{new_sample}, chain #{new_chain}; work left pending"
      ).once
      expect(sql_rows("SELECT * FROM transactions WHERE id IN (#{invalid.join(',')}) ORDER BY id")).to eq(before)
    end

    %i[forward rollback].each do |direction|
      it "rejects a nil #{direction} queue before constructing commands, dispatching, or warning" do
        rows = [
          { 'queue' => 'storage', 'forward_queue_key' => 1 },
          { 'queue' => 'unknown', 'forward_queue_key' => 0 }
        ]
        rows << { 'queue' => nil, 'forward_queue_key' => -1 } if direction == :forward
        rows << { 'queue' => 'storage' }
        rows << { 'queue' => nil } if direction == :rollback
        allow(daemon).to receive(:select_commands).with(shared_db, per_queue: true).and_return(rows)
        allow(NodeCtld::Command).to receive(:new)
        allow(daemon).to receive(:do_command)
        allow(daemon).to receive(:log)

        expect { daemon.do_commands(shared_db) }.to raise_error(NodeCtld::TransactionCheckError)
        expect(NodeCtld::Command).not_to have_received(:new)
        expect(daemon).not_to have_received(:do_command)
        expect(daemon).not_to have_received(:log)
      end
    end

    it 'keeps one representative per chain and priority before partitioning eligible roots and followers' do
      mixed_chain = insert_chain(size: 2)
      siblings = %w[storage zfs_destroy].map do |queue|
        insert_poll_transaction(queue:, priority: 20, chain_id: mixed_chain)
      end
      finished = insert_chain(state: NodeCtldSpec::TxState::CHAIN_DONE)
      local_chain = insert_chain(size: 3, progress: 1)
      predecessor = insert_poll_transaction(queue: 'storage', priority: 50, chain_id: local_chain,
                                            done: NodeCtldSpec::TxState::TX_DONE_DONE,
                                            status: NodeCtldSpec::TxState::TX_STATUS_FAILED)
      ready = insert_poll_transaction(queue: 'zfs_destroy', priority: 30, chain_id: local_chain,
                                      depends_on_id: predecessor)
      root = insert_poll_transaction(queue: 'general', priority: 25, chain_id: local_chain)
      insert_poll_transaction(queue: 'zfs_destroy', priority: 100, chain_id: local_chain, depends_on_id: ready)
      insert_poll_transaction(queue: 'zfs_destroy', priority: 100, chain_id: finished)
      insert_poll_transaction(queue: 'storage', priority: 100, done: NodeCtldSpec::TxState::TX_DONE_DONE)
      remote_node = insert_node(name: 'window-remote', ip_addr: '192.0.2.103')
      insert_poll_transaction(queue: 'zfs_destroy', priority: 100, node_id: remote_node)
      storage = insert_poll_transaction(queue: 'storage', priority: 10)

      ids = polled_ids
      expect(ids.first(2)).to eq([ready, root])
      expect(ids.last).to eq(storage)
      expect(siblings).to include(ids[2])
      expect(ids.length).to eq(4)
    end

    it 'retains a separate bounded rollback window with reverse ID ordering' do
      forward = %w[zfs_destroy storage].flat_map do |queue|
        Array.new(3) { insert_poll_transaction(queue:, priority: 20) }.first(2)
      end
      insert_rollback_predecessor(queue: 'zfs_destroy')
      unsupported = insert_rollback_predecessor(queue: 'future-queue')
      literal = insert_rollback_predecessor(queue: 'rollback', urgent: 1)

      commands = polled_commands
      expect(commands.map(&:id)).to eq(forward + [literal, unsupported])
      expect(commands.last(2).map(&:original_chain_direction)).to eq(%i[rollback rollback])
      expect(commands.last(2).map(&:urgent?)).to eq([true, false])
      expect(selected_rows(per_queue: true).last(2)).to all(include('chain_urgent_rollback' => 1))
    end
  end

  it 'records a successful transaction metadata poll using both clocks' do
    result = double(get: { 'update_time' => Time.at(123) })
    allow(shared_db).to receive(:prepared).and_return(result)
    allow(Process).to receive(:clock_gettime)
      .with(Process::CLOCK_MONOTONIC)
      .and_return(456.5)

    expect(daemon.check_commands?(shared_db)).to be(true)
    expect(daemon.last_transaction_check).to be_a(Time)
    expect(daemon.last_transaction_check_monotonic).to eq(456.5)
    expect(daemon.last_transaction_progress_monotonic).to eq(456.5)
  end

  it 'does not record a failed transaction metadata poll' do
    result = double(get: nil)
    allow(shared_db).to receive(:prepared).and_return(result)
    daemon.instance_variable_set(:@last_transaction_check, Time.at(123))
    daemon.instance_variable_set(:@last_transaction_check_monotonic, 456.5)

    expect do
      daemon.check_commands?(shared_db)
    end.to raise_error(NodeCtld::TransactionCheckError)
    expect(daemon.last_transaction_check).to eq(Time.at(123))
    expect(daemon.last_transaction_check_monotonic).to eq(456.5)
    expect(daemon.last_transaction_progress_monotonic).to be_nil
  end

  describe 'watchdog progress when polling is intentionally skipped' do
    let(:queues) { daemon.instance_variable_get(:@queues) }

    before do
      daemon.resume
      allow(queues).to receive_messages(each_value: nil, full?: false)
      allow(NodeCtld::Db).to receive(:new)
      allow(Process).to receive(:clock_gettime)
        .with(Process::CLOCK_MONOTONIC).and_return(456.5)
    end

    it 'keeps a paused transaction loop healthy without inventing a database poll' do
      daemon.pause
      daemon.work

      expect(daemon.last_transaction_progress_monotonic).to eq(456.5)
      expect(daemon.last_transaction_check_monotonic).to be_nil
      expect(NodeCtld::Db).not_to have_received(:new)
    end

    it 'records progress while every queue is full' do
      allow(queues).to receive(:full?).and_return(true)
      daemon.work

      expect(daemon.last_transaction_progress_monotonic).to eq(456.5)
      expect(daemon.last_transaction_check_monotonic).to be_nil
      expect(NodeCtld::Db).not_to have_received(:new)
    end

    it 'lets a graceful restart wait for active workers' do
      previous_status = daemon.exitstatus
      described_class.safe_exit(NodeCtld::EXIT_RESTART)
      allow(daemon).to receive(:can_stop?).and_return(false)
      daemon.work

      expect(daemon.last_transaction_progress_monotonic).to eq(456.5)
      expect(NodeCtld::Db).not_to have_received(:new)
    ensure
      described_class.safe_exit(previous_status)
    end

    it 'does not report progress before worker completion checks finish' do
      allow(queues).to receive(:each_value).and_raise(NodeCtld::TransactionCheckError)

      expect { daemon.work }.to raise_error(NodeCtld::TransactionCheckError)
      expect(daemon.last_transaction_progress_monotonic).to be_nil
    end
  end

  it 'skips execute commands while the chain is blocked' do
    cmd = instance_double(
      NodeCtld::Command,
      chain_id: 6,
      current_chain_direction: :execute,
      id: 19,
      worker_id: 6
    )
    queues = daemon.instance_variable_get(:@queues)

    allow(daemon).to receive(:chain_blocked?).with(6).and_return(true)
    allow(daemon).to receive(:log)
    allow(queues).to receive(:execute)

    daemon.send(:do_command, cmd)

    expect(queues).not_to have_received(:execute)
  end

  it 'allows rollback commands to run even when the chain is blocked' do
    cmd = instance_double(
      NodeCtld::Command,
      chain_id: 6,
      current_chain_direction: :rollback,
      id: 18,
      worker_id: 6
    )
    queues = daemon.instance_variable_get(:@queues)

    allow(daemon).to receive(:chain_blocked?).with(6).and_return(true)
    allow(daemon).to receive(:log)
    allow(queues).to receive(:execute).with(cmd).and_return(true)

    daemon.send(:do_command, cmd)

    expect(queues).to have_received(:execute).with(cmd)
    expect(daemon.instance_variable_get(:@cmd_counter)).to eq(1)
  end
end
