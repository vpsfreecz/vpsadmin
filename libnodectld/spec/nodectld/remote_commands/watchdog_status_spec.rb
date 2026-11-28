# frozen_string_literal: true

require 'spec_helper'
require 'nodectld/remote_control'
require 'nodectld/daemon'
require 'nodectld/remote_commands/base'
require 'nodectld/remote_commands/watchdog_status'

RSpec.describe NodeCtld::RemoteCommands::WatchdogStatus do
  [nil, [123, 10.0, 20.0, nil]].each do |key|
    it "returns a unified snapshot and forwards optional verification #{key.inspect}" do
      snapshot = { pid: 123, stopping: false, start_monotonic: 10.0, last_transaction_check_monotonic: nil,
                   last_transaction_progress_monotonic: 20.0, amqp: {}, watchdog_db: { state: :pending } }
      daemon = instance_double(NodeCtld::Daemon, watchdog_status: snapshot)

      expect(described_class.new({ verify_watchdog: key }, daemon).exec).to eq(ret: :ok, output: snapshot)
      expect(daemon).to have_received(:watchdog_status).with(verify_key: key)
    end
  end
end
