# frozen_string_literal: true

require 'spec_helper'
require 'timeout'
require 'nodectld/confirmations'
require 'nodectld/daemon'
require 'nodectld/worker'
require 'nodectld/commands/dataset/destroy_snapshot'
require 'nodectld/commands/dataset/recv'
require 'nodectld/commands/dataset/recv_check'
require 'nodectld/commands/dataset/send'
require 'nodectld/commands/queue/release'
require 'nodectld/commands/queue/reserve'

RSpec.describe NodeCtld::Daemon, '#work' do
  let(:daemon) { described_class.allocate }
  let(:activations) { Queue.new }
  let(:gates) { {} }
  let(:semaphore_threads) { [] }
  let(:queue_overrides) do
    %i[zfs_send zfs_recv].to_h { |name| [name, { threads: 1, urgent: 0 }] }
  end

  before do
    $CFG.patch(vpsadmin: { queues: queue_overrides })
    track_semaphore_threads

    daemon.instance_variable_set(:@start_time, Time.now - 10)
    daemon.instance_variable_set(:@cmd_counter, 0)
    daemon.instance_variable_set(:@blockers_mutex, Mutex.new)
    daemon.instance_variable_set(:@chain_blockers, {})
    daemon.instance_variable_set(:@cmd_db, shared_db)
    daemon.instance_variable_set(:@cmd_db_created, Time.now)
    daemon.instance_variable_set(:@queues, NodeCtld::Queues.new(daemon))
    allow(described_class).to receive(:instance).and_return(daemon)
    # Poll on demand rather than waiting for the information_schema timestamp.
    allow(daemon).to receive(:check_commands?).with(shared_db).and_return(true)
    # Reaping must save on the fixture connection, on the polling thread only.
    polling_thread = Thread.current
    fixture_db = shared_db
    allow(NodeCtld::Db).to receive(:open) do |&block|
      raise 'Worker cannot use the shared fixture connection' unless Thread.current == polling_thread

      block.call(fixture_db)
    end

    stub_effect(NodeCtld::Commands::Dataset::DestroySnapshot, :zfs)
    stub_effect(NodeCtld::Commands::Dataset::RecvCheck, :zfs)
    stub_effect(NodeCtld::Commands::Dataset::Recv, :exec)
    stub_effect(NodeCtld::Commands::Dataset::Send, :exec)
  end

  after do
    gates.each_value(&:close)

    begin
      queues&.each_value do |queue|
        queue.each_value do |worker|
          thread = worker_thread(worker)
          thread.kill.join unless thread.join(5)
        end
      end
    ensure
      semaphore_threads.each { |thread| thread.kill.join }
    end
  end

  def track_semaphore_threads
    allow(NodeCtld::TransactionQueue::Semaphore).to receive(:new).and_wrap_original do |build, size|
      build.call(size).tap do |semaphore|
        allow(semaphore).to receive(:start).and_wrap_original do |start|
          start.call.tap { |thread| semaphore_threads << thread }
        end
      end
    end
  end

  def stub_effect(klass, method)
    events = activations
    held = gates

    allow(klass).to receive(:new).and_wrap_original do |build, command, options|
      build.call(command, options).tap do |handler|
        handler.define_singleton_method(method) do |*|
          gate = held[command.id]
          events << command.id
          gate&.pop
          { ret: :ok }
        end
      end
    end
  end

  def worker_thread(worker)
    worker.instance_variable_get(:@thread)
  end

  def queues
    daemon.queues
  end

  def active_ids(name)
    queues[name].each_value.map { |worker| worker.cmd.id }
  end

  def finish(*ids)
    workers = []
    queues.each_value { |queue| queue.each_value { |worker| workers << worker } }

    ids.each do |id|
      worker = workers.find { |w| w.cmd.id == id }
      raise "Transaction #{id} was not admitted" unless worker
      raise "Worker for transaction #{id} did not finish" unless worker_thread(worker).join(5)
    end
  end

  def next_activation
    activations.pop(timeout: 5)
  end

  def poll_until_admitted(id)
    Timeout.timeout(5, Timeout::Error, "Transaction not admitted: #{id}") do
      until queues.has_transaction?(id)
        daemon.work
        Thread.pass
      end
    end
  end

  def insert_step(handle:, queue:, chain: insert_chain, depends_on: nil, priority: 0, args: {},
                  reversible: NodeCtldSpec::TxState::TX_REVERSIBLE)
    insert_transaction(
      transaction_chain_id: chain,
      depends_on_id: depends_on,
      handle: handle,
      queue: queue.to_s,
      priority:,
      reversible:,
      input: {
        transaction_chain: chain,
        depends_on:,
        handle:,
        node: NodeCtldSpec::BaselineSeed.ids.fetch(:node_id),
        reversible:,
        input: args
      }
    )
  end

  def confirmed_snapshot
    { dataset_name: 'fixture', snapshot: { name: 'snapshot', confirmed: 'confirmed' } }
  end

  def insert_destroy(queue: :zfs_destroy, priority: 10)
    insert_step(handle: 5212, queue:, priority:, reversible: NodeCtldSpec::TxState::TX_NOT_REVERSIBLE,
                args: confirmed_snapshot.merge(pool_fs: 'test/pool'))
  end

  # Put both reserved endpoints in one local scheduler fixture so competing
  # commands can probe both transfer queues without any real transfer or ZFS.
  def insert_transfer
    chain = insert_chain(size: 7)
    reserve_send = insert_step(handle: 101, queue: :queue, chain:, args: { queue: :zfs_send })
    reserve_recv = insert_step(handle: 101, queue: :queue, chain:, depends_on: reserve_send, args: { queue: :zfs_recv })
    recv = insert_step(handle: 5220, queue: :zfs_recv, chain:, depends_on: reserve_recv)
    send_id = insert_step(handle: 5221, queue: :zfs_send, chain:, depends_on: recv)
    check = insert_step(handle: 5222, queue: :storage, chain:, depends_on: send_id,
                        args: confirmed_snapshot.merge(dst_pool_fs: 'test/backup'))
    release_recv = insert_step(handle: 102, queue: :general, chain:, depends_on: check, args: { queue: :zfs_recv })
    release_send = insert_step(handle: 102, queue: :general, chain:, depends_on: release_recv, args: { queue: :zfs_send })
    [chain, reserve_send, reserve_recv, recv, send_id, check, release_recv, release_send]
  end

  def tx_done(id)
    sql_value('SELECT done FROM transactions WHERE id = ?', id)
  end

  def expect_finished(ids)
    placeholders = Array.new(ids.size, '?').join(', ')
    rows = sql_rows("SELECT id, done, status FROM transactions WHERE id IN (#{placeholders})", *ids)
    expect(rows.map { |row| row.values_at('id', 'done', 'status') }).to match_array(ids.map { |id| [id, 1, 1] })
  end

  context 'with one slot per queue' do
    let(:queue_overrides) do
      NodeCtld::Queues::QUEUES.to_h { |name| [name, { threads: 1, urgent: 0 }] }
    end

    [%i[general storage], %i[storage general]].each do |hot, cold|
      it "admits #{cold} work on one poll despite a paused #{hot} backlog" do
        queues[hot].pause
        handle = NodeCtldSpec::TestHandles::OK
        backlog = Array.new(queues.total_limit + 1) { insert_step(handle:, queue: hot, priority: 10) }
        peer = insert_step(handle:, queue: cold, priority: 0)

        daemon.work
        expect(active_ids(cold)).to eq([peer])
        expect(queues.worker_count).to eq(1)
        expect(active_ids(hot)).to be_empty
        finish(peer)

        daemon.work # Reap and persist the peer while the hot queue is still paused.
        expect_finished([peer])
        expect(queues[hot]).not_to be_open
        expect(backlog.map { |id| tx_done(id) }).to all(eq(0))
        expect(daemon.can_stop?).to be(true)

        queues[hot].resume
        backlog.each do |id|
          poll_until_admitted(id)
          expect(active_ids(hot)).to eq([id])
          finish(id)
        end
        daemon.work
        expect_finished(backlog)
        expect(daemon.can_stop?).to be(true)
      end
    end
  end

  it 'admits storage and receive verification through a saturated destroy backlog, then drains it' do
    destroy = insert_destroy(priority: 20)
    gates[destroy] = Queue.new
    daemon.work
    expect(next_activation).to eq(destroy)
    expect(queues[:zfs_destroy].total_size).to eq(1)
    expect(active_ids(:zfs_destroy)).to eq([destroy])

    chain, reserve_send, reserve_recv, recv, send_id, check, release_recv, release_send = insert_transfer
    [send_id, check].each { |id| gates[id] = Queue.new }

    [reserve_send, reserve_recv, recv].each do |id|
      poll_until_admitted(id)
      finish(id)
    end
    expect(next_activation).to eq(recv)

    send_rival = insert_step(handle: NodeCtldSpec::TestHandles::OK, queue: :zfs_send, priority: 2)
    recv_rival = insert_step(handle: NodeCtldSpec::TestHandles::OK, queue: :zfs_recv, priority: 2)
    # A paused predecessor leaves no same-chain worker that could mask early admission.
    queues[:zfs_send].pause
    daemon.work
    expect(active_ids(:storage)).to be_empty
    expect(active_ids(:zfs_recv)).to be_empty
    expect(tx_done(send_id)).to eq(0)
    expect(tx_done(check)).to eq(0)

    queues[:zfs_send].resume
    daemon.work
    expect(active_ids(:zfs_send)).to eq([send_id])
    expect(next_activation).to eq(send_id)
    backlog = Array.new(queues.total_limit + 1) { insert_destroy }
    daemon.work
    expect(active_ids(:storage)).to be_empty
    expect(tx_done(check)).to eq(0)
    gates[send_id].close
    finish(send_id)

    ordinary = insert_step(handle: NodeCtldSpec::TestHandles::OK, queue: :storage)
    daemon.work # Reap Send, then both storage commands must enter on this poll.
    expect(active_ids(:storage)).to contain_exactly(ordinary, check)
    expect(active_ids(:zfs_destroy)).to eq([destroy])
    expect(next_activation).to eq(check)
    daemon.work
    expect(active_ids(:general)).to be_empty
    expect(active_ids(:zfs_send)).to be_empty
    expect(active_ids(:zfs_recv)).to be_empty
    expect([tx_done(release_recv), tx_done(release_send)]).to eq([0, 0])
    expect(queues[:zfs_send].reservations).to eq([chain])
    expect(queues[:zfs_recv].reservations).to eq([chain])

    queues[:zfs_destroy].pause
    gates[destroy].close
    gates[check].close
    finish(destroy, check)

    daemon.work # Reap verification; only the destination release is eligible.
    expect(active_ids(:general)).to eq([release_recv])
    finish(release_recv)
    expect(queues[:zfs_recv].reservations).to be_empty
    expect(queues[:zfs_send].reservations).to eq([chain])

    daemon.work
    expect(active_ids(:general)).to eq([release_send])
    finish(release_send)
    expect(queues[:zfs_send].reservations).to be_empty

    rivals = [recv_rival, send_rival]
    Timeout.timeout(5, Timeout::Error, 'Competing transfers did not obtain the released slots') do
      until rivals.all? { |id| tx_done(id) == 1 }
        daemon.work
        Thread.pass
      end
    end
    expect(active_ids(:zfs_destroy)).to be_empty
    expect(activations).to be_empty

    queues[:zfs_destroy].resume
    backlog.each do |id|
      poll_until_admitted(id)
      expect(active_ids(:zfs_destroy)).to eq([id])
      expect(next_activation).to eq(id)
      finish(id)
    end
    daemon.work
    expect(activations).to be_empty
    expect(daemon.can_stop?).to be(true)
    completed = [destroy, ordinary, reserve_send, reserve_recv, recv, send_id, check, release_recv, release_send, *rivals]
    expect_finished(completed + backlog)
  end

  it 'keeps a legacy snapshot destroy on its persisted storage queue' do
    legacy = insert_destroy(queue: :storage)
    selected = insert_destroy
    [legacy, selected].each { |id| gates[id] = Queue.new }

    daemon.work
    expect(active_ids(:storage)).to eq([legacy])
    expect(active_ids(:zfs_destroy)).to eq([selected])
    expect([next_activation, next_activation]).to contain_exactly(legacy, selected)

    [legacy, selected].each { |id| gates[id].close }
    finish(legacy, selected)
    daemon.work
    expect(sql_rows('SELECT queue FROM transactions WHERE id IN (?, ?) ORDER BY id', legacy, selected))
      .to eq([{ 'queue' => 'storage' }, { 'queue' => 'zfs_destroy' }])
    expect_finished([legacy, selected])
  end

  it 'releases a transfer slot through reservation rollback after a chain failure' do
    chain = insert_chain(size: 3)
    reserve = insert_step(handle: 101, queue: :queue, chain:, args: { queue: :zfs_send })
    fail_step = insert_step(handle: NodeCtldSpec::TestHandles::FAIL_EXEC, queue: :storage, chain:, depends_on: reserve)
    release = insert_step(handle: 102, queue: :general, chain:, depends_on: fail_step, args: { queue: :zfs_send })
    poll_until_admitted(reserve)
    finish(reserve)
    expect(queues[:zfs_send].reservations).to eq([chain])

    rival = insert_step(handle: NodeCtldSpec::TestHandles::OK, queue: :zfs_send)
    daemon.work
    expect(active_ids(:storage)).to eq([fail_step])
    expect(active_ids(:zfs_send)).to be_empty
    finish(fail_step)

    daemon.work
    expect(active_ids(:general)).to be_empty
    expect(active_ids(:rollback)).to eq([reserve])
    finish(reserve)
    expect(queues[:zfs_send].reservations).to be_empty
    poll_until_admitted(rival)
    finish(rival)
    daemon.work

    expect_finished([rival])
    expect(tx_done(reserve)).to eq(NodeCtldSpec::TxState::TX_DONE_ROLLED_BACK)
    failure = JSON.parse(sql_value('SELECT output FROM transactions WHERE id = ?', fail_step))
    expect(failure.fetch('execute')).to include('status' => 'failed', 'exitstatus' => 23)
    expect(failure.fetch('rollback')).to include('status' => 'ok')
    expect(sql_value('SELECT status FROM transactions WHERE id = ?', release)).to eq(0)
    expect(sql_value('SELECT started_at FROM transactions WHERE id = ?', release)).to be_nil
    expect(sql_value('SELECT state FROM transaction_chains WHERE id = ?', chain)).to eq(NodeCtldSpec::TxState::CHAIN_FAILED)
    expect(daemon.can_stop?).to be(true)
  end

  context 'with two configured destroy slots' do
    let(:queue_overrides) { super().merge(zfs_destroy: { threads: 2 }) }

    it 'allows two destroys to overlap while queuing a third' do
      first, second, third = Array.new(3) { insert_destroy }
      [first, second].each { |id| gates[id] = Queue.new }

      daemon.work
      expect(active_ids(:zfs_destroy)).to contain_exactly(first, second)
      expect([next_activation, next_activation]).to contain_exactly(first, second)
      expect(tx_done(third)).to eq(0)

      gates[first].close
      finish(first)
      poll_until_admitted(third)
      expect(active_ids(:zfs_destroy)).to contain_exactly(second, third)
      expect(next_activation).to eq(third)

      gates[second].close
      finish(second, third)
      daemon.work
      expect(activations).to be_empty
      expect(daemon.can_stop?).to be(true)
      expect_finished([first, second, third])
    end
  end
end
