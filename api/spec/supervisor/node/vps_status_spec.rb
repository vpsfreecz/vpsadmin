# frozen_string_literal: true

require 'spec_helper'

RSpec.describe VpsAdmin::Supervisor::Node::VpsStatus do
  let(:node) { SpecSeed.node }
  let(:timestamp) { Time.utc(2026, 4, 5, 13, 0, 0) }
  let(:now) { Time.utc(2026, 4, 5, 13, 15, 0) }

  def status_payload(vps, overrides = {})
    {
      'id' => vps.id,
      'time' => timestamp.to_i,
      'status' => true,
      'running' => true,
      'in_rescue_mode' => false,
      'uptime' => 7200,
      'loadavg' => { '1' => 0.4, '5' => 0.3, '15' => 0.2 },
      'process_count' => 31,
      'used_memory' => 512 * 1024 * 1024,
      'cpu_usage' => 40.0,
      'hostname' => 'runtime-hostname'
    }.merge(overrides)
  end

  before do
    allow(Time).to receive(:now).and_return(now)
  end

  describe '#start' do
    def subscribe_statuses
      channel = SupervisorConsumerHelpers::FakeSupervisorChannel.new
      described_class.new(channel, node).start
      channel.queues.fetch("node:#{node.domain_name}:vps_statuses")
    end

    context 'with a retained VPS and disabled resource uses' do
      let(:fixture) { build_standalone_vps_fixture(node:) }
      let(:vps) { fixture.fetch(:vps) }

      def resource_uses
        ClusterResourceUse.where(
          id: [vps, fixture.fetch(:dataset_in_pool)].flat_map do |obj|
            ClusterResourceUse.for_obj(obj).pluck(:id)
          end
        )
      end

      before do
        vps.update!(object_state: :soft_delete, manage_hostname: false, autostart_enable: true)
        resource_uses.update_all(enabled: false)
        allow(TransactionChains::Vps::Autostart).to receive(:fire2)
      end

      it 'persists stopped, manually running and stopped samples without managing the retained VPS' do
        original_hostname = vps.hostname
        original_uses = resource_uses.order(:id).pluck(:id, :enabled, :value)
        expect(original_uses.length).to eq(4)
        expect(original_uses.map { |row| row[1] }).to all(be(false))
        current = set_vps_running!(vps)
        current.update!(halted: true, uptime: 10, used_memory: 128, cpu_idle: 50)
        queue = subscribe_statuses

        [false, true, false].each_with_index do |running, index|
          sample_time = timestamp + (index * 60)
          queue.publish(status_payload(vps, 'running' => running, 'time' => sample_time.to_i).to_json)

          current.reload
          expect(current.status).to be(true)
          expect(current.is_running).to be(running)
          expect(vps.reload.is_running).to be(running)
          expect(current.updated_at).to eq(sample_time)
          expect(current.halted).to be(false)
          expect(current.cpus).to eq(2)
          expect(current.total_memory).to eq(2048)
          expect(current.total_swap).to eq(0)
          expect(current.uptime).to eq(running ? 7200 : nil)
          expect(current.loadavg1).to eq(running ? 0.4 : nil)
          expect(current.process_count).to eq(running ? 31 : nil)
          expect(current.used_memory).to eq(running ? 512 : nil)
          expect(current.cpu_idle).to eq(running ? 80.0 : nil)
          expect(vps.object_state).to eq('soft_delete')
          expect(vps.hostname).to eq(original_hostname)
          expect(vps.autostart_enable).to be(true)
          expect(resource_uses.order(:id).pluck(:id, :enabled, :value)).to eq(original_uses)
        end

        logs = VpsStatus.where(vps:).order(:id)
        expect(logs.pluck(:is_running)).to eq([false, true, false])
        expect(logs.pluck(:created_at)).to eq([timestamp, timestamp + 60, timestamp + 120])
        # History keeps the preceding running interval's average on a stop.
        expect(logs.pluck(:used_memory)).to eq([nil, 512, 512])
        expect(TransactionChains::Vps::Autostart).not_to have_received(:fire2)
        expect(TransactionChain.count).to eq(0)
      end

      it 'ignores an in-flight pre-delete hostname while saving runtime metrics' do
        original_hostname = vps.hostname

        subscribe_statuses.publish(status_payload(vps, 'hostname' => 'stale-pre-delete-hostname').to_json)

        current = VpsCurrentStatus.find_by!(vps:)
        expect(current.is_running).to be(true)
        expect(current.used_memory).to eq(512)
        expect(vps.reload.hostname).to eq(original_hostname)
        expect(vps.object_state).to eq('soft_delete')
      end

      it 'keeps known running state independent of unavailable measurements and waits to consume halt' do
        current = set_vps_running!(vps)
        current.update!(halted: true, uptime: 10, used_memory: 128, cpu_idle: 50)
        queue = subscribe_statuses

        queue.publish(status_payload(vps, 'status' => false, 'running' => true, 'in_rescue_mode' => true).to_json)

        current.reload
        expect(current.status).to be(false)
        expect(current.is_running).to be(true)
        expect(vps.reload.is_running).to be(true)
        expect(current.in_rescue_mode).to be(true)
        expect(current.updated_at).to eq(timestamp)
        expect(current.halted).to be(true)
        expect(current.uptime).to be_nil
        expect(current.used_memory).to be_nil
        expect(current.cpu_idle).to be_nil
        expect(VpsStatus.find_by!(vps:).status).to be(false)

        queue.publish(status_payload(vps, 'running' => false, 'time' => (timestamp + 60).to_i).to_json)
        expect(current.reload.halted).to be(false)
        expect(vps.reload.autostart_enable).to be(true)
        expect(TransactionChains::Vps::Autostart).not_to have_received(:fire2)
      end
    end

    %i[active suspended].each do |state|
      it "preserves hostname sync and halt-triggered autostart disable for #{state} VPSes" do
        vps = build_standalone_vps_fixture(node:).fetch(:vps)
        vps.update!(object_state: state, manage_hostname: false, autostart_enable: true)
        queue = subscribe_statuses
        queue.publish(status_payload(vps).to_json)
        expect(vps.reload.hostname).to eq('runtime-hostname')
        current = VpsCurrentStatus.find_by!(vps:)
        current.update!(halted: true)
        allow(TransactionChains::Vps::Autostart).to receive(:fire2)

        queue.publish(status_payload(vps, 'running' => false, 'time' => (timestamp + 60).to_i).to_json)

        expect(current.reload.halted).to be(false)
        expect(current.is_running).to be(false)
        expect(TransactionChains::Vps::Autostart).to have_received(:fire2).with(
          args: [vps], kwargs: { enable: false }
        )
      end
    end

    it 'ignores hard-deleted VPSes without creating status or history' do
      vps = build_standalone_vps_fixture(node:).fetch(:vps)
      vps.update!(object_state: :hard_delete)

      subscribe_statuses.publish(status_payload(vps).to_json)

      expect(VpsCurrentStatus.where(vps_id: vps.id)).not_to exist
      expect(VpsStatus.where(vps_id: vps.id)).not_to exist
    end

    it 'does not update VPSes assigned to a different node' do
      other_vps = build_standalone_vps_fixture(node: SpecSeed.other_node).fetch(:vps)
      channel = SupervisorConsumerHelpers::FakeSupervisorChannel.new
      described_class.new(channel, node).start

      queue = channel.queues.fetch("node:#{node.domain_name}:vps_statuses")
      queue.publish(status_payload(other_vps).to_json)

      expect(VpsCurrentStatus.where(vps: other_vps)).not_to exist
    end

    it 'ignores unknown VPS ids without crashing the subscriber' do
      unknown_id = Vps.maximum(:id).to_i + 10_000
      channel = SupervisorConsumerHelpers::FakeSupervisorChannel.new
      described_class.new(channel, node).start
      queue = channel.queues.fetch("node:#{node.domain_name}:vps_statuses")

      expect do
        queue.publish(status_payload(Vps.new(id: unknown_id)).to_json)
      end.not_to raise_error

      expect(VpsCurrentStatus.where(vps_id: unknown_id)).not_to exist
    end
  end

  describe '#update_status' do
    let(:supervisor) { described_class.new(nil, node) }

    it 'creates current status with runtime flags and metrics' do
      vps = build_standalone_vps_fixture(node:).fetch(:vps)
      current = VpsCurrentStatus.find_or_initialize_by(vps:)

      supervisor.send(:update_status, current, status_payload(vps))

      current.reload
      expect(current.status).to be(true)
      expect(current.is_running).to be(true)
      expect(current.in_rescue_mode).to be(false)
      expect(current.cpus).to eq(2)
      expect(current.total_memory).to eq(2048)
      expect(current.total_swap).to eq(0)
      expect(current.uptime).to eq(7200)
      expect(current.loadavg1).to eq(0.4)
      expect(current.process_count).to eq(31)
      expect(current.used_memory).to eq(512)
      expect(current.cpu_idle).to eq(80.0)
      expect(current.last_log_at).to eq(now)
      expect(current.update_count).to eq(1)
      expect(vps.reload.hostname).to eq('runtime-hostname')

      log = VpsStatus.find_by!(vps:)
      expect(log.created_at).to eq(timestamp)
      expect(log.is_running).to be(true)
      expect(log.used_memory).to eq(512)
    end

    it 'tolerates missing load averages while the VPS is running' do
      vps = build_standalone_vps_fixture(node:).fetch(:vps)
      current = VpsCurrentStatus.find_or_initialize_by(vps:)

      expect do
        supervisor.send(:update_status, current, status_payload(vps, 'loadavg' => nil))
      end.not_to raise_error

      current.reload
      expect(current.loadavg1).to be_nil
      expect(current.loadavg5).to be_nil
      expect(current.loadavg15).to be_nil
    end

    it 'clears runtime-only metrics when the VPS is stopped' do
      vps = build_standalone_vps_fixture(node:).fetch(:vps)
      current = set_vps_running!(vps)
      current.update!(
        uptime: 10,
        loadavg1: 1.0,
        loadavg5: 1.0,
        loadavg15: 1.0,
        process_count: 9,
        used_memory: 128,
        cpu_idle: 50.0
      )

      supervisor.send(
        :update_status,
        current,
        status_payload(vps, 'status' => true, 'running' => false)
      )

      current.reload
      expect(current.status).to be(true)
      expect(current.is_running).to be(false)
      expect(current.uptime).to be_nil
      expect(current.loadavg1).to be_nil
      expect(current.process_count).to be_nil
      expect(current.used_memory).to be_nil
      expect(current.cpu_idle).to be_nil
    end

    it 'adds rolling sums between log intervals' do
      vps = build_standalone_vps_fixture(node:).fetch(:vps)
      current = VpsCurrentStatus.find_or_initialize_by(vps:)
      supervisor.send(:update_status, current, status_payload(vps))

      current.reload
      supervisor.send(
        :update_status,
        current,
        status_payload(
          vps,
          'time' => (timestamp + 60).to_i,
          'process_count' => 39,
          'used_memory' => 1024 * 1024 * 1024,
          'cpu_usage' => 20.0
        )
      )

      current.reload
      expect(current.update_count).to eq(2)
      expect(current.sum_process_count).to eq(70)
      expect(current.sum_used_memory).to eq(1536)
      expect(current.sum_cpu_idle).to eq(170.0)
      expect(VpsStatus.where(vps:).count).to eq(1)
    end
  end
end
