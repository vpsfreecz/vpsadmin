# frozen_string_literal: true

require 'rspec'
require 'nodectld/ct_monitor'
require 'nodectld/node_bunny'

OsCtl::Lib::Logger.setup(:none)

RSpec.describe NodeCtld::CtMonitor do
  subject(:monitor) { described_class.new }

  let(:channel) { instance_double(Bunny::Channel) }
  let(:exchange) { instance_double(Bunny::Exchange) }

  before do
    allow(NodeCtld::NodeBunny).to receive_messages(
      create_channel: channel, exchange_name: 'node:test-node', publish_wait: nil
    )
    allow(channel).to receive(:direct).with('node:test-node').and_return(exchange)
  end

  def process_event(type, action: 'restart', id: '123')
    # Match the JSON decoding used by the real monitor reader. Keep producer-only
    # fields to check that the existing VPS event projection stays unchanged.
    wire = {
      type:,
      opts: { pool: 'tank', id:, action:, time: 1_700_000_007 }
    }.to_json
    monitor.send(:process_event, JSON.parse(wire, symbolize_names: true))
  end

  def payload(action)
    %({"id":123,"time":1700000007,"type":"oomd","opts":{"action":"#{action}"}})
  end

  %w[osctl_oomd osguard_oom].each do |type|
    context "with #{type}" do
      %w[restart stop].each do |action|
        it "publishes one unchanged #{action} VPS event with the original second" do
          process_event(type, action:)

          expect(NodeCtld::NodeBunny).to have_received(:publish_wait).with(
            exchange, payload(action), content_type: 'application/json', routing_key: 'vps_events'
          ).once
        end
      end

      ['0', '-1', 'not-a-vps', nil].each do |id|
        it "ignores nonpositive VPS ID #{id.inspect}" do
          process_event(type, id:)

          expect(NodeCtld::NodeBunny).not_to have_received(:publish_wait)
        end
      end

      it 'retains the existing positive id.to_i conversion' do
        process_event(type, id: '00123')

        expect(NodeCtld::NodeBunny).to have_received(:publish_wait).with(
          exchange, payload('restart'), content_type: 'application/json', routing_key: 'vps_events'
        ).once
      end

      it 'passes the action through without adding validation' do
        process_event(type, action: 'other')

        expect(NodeCtld::NodeBunny).to have_received(:publish_wait).with(
          exchange, payload('other'), content_type: 'application/json', routing_key: 'vps_events'
        ).once
      end
    end
  end

  %w[restart stop].each do |action|
    it "publishes byte-equivalent #{action} events for both producer names" do
      messages = []
      allow(NodeCtld::NodeBunny).to receive(:publish_wait) do |*args, **options|
        messages << [args, options]
      end

      process_event('osctl_oomd', action:)
      process_event('osguard_oom', action:)

      expected = [[exchange, payload(action)], { content_type: 'application/json', routing_key: 'vps_events' }]
      expect(messages).to eq([expected, expected])
    end
  end

  it 'retains distinct downstream actions' do
    process_event('osguard_oom', action: 'restart')
    process_event('osguard_oom', action: 'stop')

    %w[restart stop].each do |action|
      expect(NodeCtld::NodeBunny).to have_received(:publish_wait).with(
        exchange, payload(action), content_type: 'application/json', routing_key: 'vps_events'
      ).once
    end
  end

  %w[osguard_oom_restart osguard_oom_stop osguard_oom_extra unrelated].each do |type|
    it "ignores the unsupported type #{type}" do
      process_event(type)

      expect(NodeCtld::NodeBunny).not_to have_received(:publish_wait)
    end
  end
end
