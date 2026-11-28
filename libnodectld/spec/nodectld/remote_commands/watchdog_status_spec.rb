# frozen_string_literal: true

require 'spec_helper'
require 'nodectld/remote_control'
require 'nodectld/daemon'
require 'nodectld/remote_commands/base'
require 'nodectld/remote_commands/watchdog_status'

RSpec.describe NodeCtld::RemoteCommands::WatchdogStatus do
  it 'returns transaction-poll timestamps without accessing the database' do
    daemon = instance_double(
      NodeCtld::Daemon,
      start_monotonic: 12.5,
      last_transaction_check_monotonic: 34.5,
      last_transaction_progress_monotonic: 56.5,
      amqp_watchdog_status: { amqp: { episode: 1 }, amqp_db: { state: :pending } }
    )

    expect(described_class.new({}, daemon).exec).to eq(
      ret: :ok,
      output: {
        start_monotonic: 12.5,
        last_transaction_check_monotonic: 34.5,
        last_transaction_progress_monotonic: 56.5,
        amqp: { episode: 1 }, amqp_db: { state: :pending }
      }
    )
    expect(daemon).to have_received(:amqp_watchdog_status).with(verify_episode: nil)
  end
end
