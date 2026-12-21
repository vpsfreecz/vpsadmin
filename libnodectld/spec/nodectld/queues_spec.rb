# frozen_string_literal: true

require 'spec_helper'
require 'nodectld/worker'
require 'nodectld/queues'

RSpec.describe NodeCtld::Queues do
  def build_queues
    described_class.new(instance_double(NodeCtldSpec::FakeDaemon, start_time: Time.now - 10))
  end

  def fake_cmd(id, queue: :vps, direction: :execute, priority: 0)
    NodeCtldSpec::FakeCmd.new(
      id: id,
      chain_id: id + 100,
      queue: queue,
      urgent: false,
      priority: priority,
      current_chain_direction: direction
    )
  end

  def destroy_cmd(id, queue: 'zfs_destroy', chain_id: id + 100, urgent: 0, chain_state: NodeCtldSpec::TxState::CHAIN_QUEUED)
    NodeCtld::Command.new(
      'id' => id, 'transaction_chain_id' => chain_id, 'handle' => 5212,
      'queue' => queue, 'urgent' => urgent, 'chain_state' => chain_state
    )
  end

  it 'routes execute-direction commands to the transaction queue' do
    queues = build_queues
    cmd = fake_cmd(1, queue: :vps)

    expect(queues.execute(cmd)).to be_truthy
    expect(queues[:vps].busy?(cmd.chain_id)).to be(true)
  end

  it 'routes rollback-direction commands to the rollback queue' do
    queues = build_queues
    cmd = fake_cmd(1, queue: :vps, direction: :rollback)

    expect(queues.execute(cmd)).to be_truthy
    expect(queues[:rollback].busy?(cmd.chain_id)).to be(true)
    expect(queues[:vps].busy?(cmd.chain_id)).to be(false)
  end

  it 'reports busy chains, free slots, and executing transactions' do
    queues = build_queues
    cmd = fake_cmd(1, queue: :network)

    expect(queues.free_slot?(cmd)).to be(true)
    expect(queues.execute(cmd)).to be_truthy
    expect(queues.busy?(cmd.chain_id)).to be(true)
    expect(queues.has_transaction?(cmd.id)).to be(true)
  end

  describe 'destroy queue admission' do
    let(:queues) { build_queues }

    before do
      allow(NodeCtld::Worker).to receive(:new) { |cmd| NodeCtldSpec::FakeWorker.new(cmd) }
    end

    it 'dispatches the same handle using its persisted queue, with rollback taking precedence' do
      legacy = destroy_cmd(1, queue: 'storage')
      destroy = destroy_cmd(2)
      rollback = destroy_cmd(3, chain_state: NodeCtldSpec::TxState::CHAIN_ROLLBACKING)

      expect(queues.execute(legacy)).to be_truthy
      expect(queues.execute(destroy)).to be_truthy
      expect(queues.execute(rollback)).to be_truthy
      expect(queues[:storage].busy?(legacy.chain_id)).to be(true)
      expect(queues[:zfs_destroy].busy?(destroy.chain_id)).to be(true)
      expect(queues[:rollback].busy?(rollback.chain_id)).to be(true)
    end

    [0, 1].each do |urgent|
      it "admits two additional urgent destroys when the first command has urgent=#{urgent}" do
        expect(queues.execute(destroy_cmd(1, urgent:))).to be_truthy
        expect(queues.execute(destroy_cmd(2))).to be(false)
        expect(queues.execute(destroy_cmd(3, urgent: 1))).to be_truthy
        expect(queues.execute(destroy_cmd(4, urgent: 1))).to be_truthy
        expect(queues.execute(destroy_cmd(5, urgent: 1))).to be(false)
        expect(queues[:zfs_destroy].used).to eq(3)
      end
    end

    it 'counts urgent workers against four configured ordinary slots before using the urgent allowance' do
      $CFG.patch(vpsadmin: { queues: { zfs_destroy: { threads: 4, urgent: 2 } } })

      expect(queues.execute(destroy_cmd(1, urgent: 1))).to be_truthy
      (2..4).each { |id| expect(queues.execute(destroy_cmd(id))).to be_truthy }
      expect(queues.execute(destroy_cmd(5))).to be(false)
      expect(queues.execute(destroy_cmd(6, urgent: 1))).to be_truthy
      expect(queues.execute(destroy_cmd(7, urgent: 1))).to be_truthy
      expect(queues.execute(destroy_cmd(8, urgent: 1))).to be(false)
      expect(queues[:zfs_destroy].used).to eq(6)
    end

    it 'shares a single slot when urgent capacity is set to zero' do
      $CFG.patch(vpsadmin: { queues: { zfs_destroy: { urgent: 0 } } })

      expect(queues.execute(destroy_cmd(1, urgent: 1))).to be_truthy
      expect(queues.execute(destroy_cmd(2))).to be(false)
      expect(queues.execute(destroy_cmd(3, urgent: 1))).to be(false)
      expect(queues[:zfs_destroy].used).to eq(1)
    end

    it 'pauses destroy admission without pausing storage or bypassing cross-queue chain exclusion' do
      queues[:zfs_destroy].pause
      legacy = destroy_cmd(1, queue: 'storage')
      destroy = destroy_cmd(2, urgent: 1)

      expect(queues.execute(destroy)).to be(false)
      expect(queues.execute(legacy)).to be_truthy
      expect(queues[:zfs_destroy].used).to eq(0)

      queues[:zfs_destroy].resume
      expect(queues.execute(destroy_cmd(3, chain_id: legacy.chain_id))).to be(false)
      expect(queues.execute(destroy)).to be_truthy
      expect(queues[:zfs_destroy].used).to eq(1)
    end
  end

  it 'reserves queues and prunes finished chain reservations' do
    queues = build_queues
    cmd = fake_cmd(1, queue: :vps, priority: 9)
    db = instance_double(NodeCtld::Db)

    queues.reserve(%i[vps network], cmd)

    expect(queues[:vps].reservations).to eq([cmd.chain_id])
    expect(queues[:network].reservations).to eq([cmd.chain_id])

    allow(db).to receive(:query).and_return([{ 'id' => cmd.chain_id }])

    expect(queues.prune_reservations(db)).to eq(2)
    expect(queues[:vps].reservations).to eq([])
    expect(queues[:network].reservations).to eq([])
  end

  it 'reports worker count and total limits' do
    queues = build_queues

    queues.execute(fake_cmd(1, queue: :vps))
    queues.execute(fake_cmd(2, queue: :network))

    other_slots = (NodeCtld::Queues::QUEUES.length - 1) * 3
    expect(queues.worker_count).to eq(2)
    expect(queues.total_limit).to eq(other_slots + 3)
  end
end
