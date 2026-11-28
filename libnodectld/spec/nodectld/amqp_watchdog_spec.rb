# frozen_string_literal: true

require 'spec_helper'
require 'nodectld/amqp_watchdog'

RSpec.describe NodeCtld::AmqpWatchdog do
  subject(:watchdog) { described_class.new(clock: -> { clock.now }) }

  let(:clock) { Struct.new(:now).new(100.0) }

  before { watchdog.ready }

  it 'keeps an idle connection healthy and removes a normal completed operation' do
    clock.now = 10_000
    expect(watchdog.snapshot[:started_at]).to be_nil
    token = watchdog.started(:publish)
    expect(watchdog.snapshot[:operations].size).to eq(1)
    watchdog.finished(token)
    expect(watchdog.snapshot[:started_at]).to be_nil
  end

  it 'retains the original episode through retries and a failed operation' do
    token = watchdog.started(:channel)
    watchdog.finished(token, failed: true)
    clock.now = 200
    watchdog.recovery_started
    clock.now = 500
    watchdog.recovery_started
    expect(watchdog.snapshot).to include(started_at: 100.0, episode: 1, recovering: true)
  end

  it 'ages only the oldest outstanding operation during overlapping healthy traffic' do
    first = watchdog.started(:publish)
    clock.now = 200
    second = watchdog.started(:setup)
    watchdog.finished(second)
    expect(watchdog.snapshot[:started_at]).to eq(100)
    clock.now = 250
    second = watchdog.started(:setup)
    watchdog.finished(first)
    expect(watchdog.snapshot[:started_at]).to eq(250)
    clock.now = 300
    third = watchdog.started(:publish)
    watchdog.finished(second)
    expect(watchdog.snapshot[:started_at]).to eq(300)
    watchdog.finished(third)
    expect(watchdog.snapshot[:started_at]).to be_nil
  end

  it 'does not advance a latched failure age when the oldest operation completes' do
    first = watchdog.started(:publish)
    clock.now = 200
    watchdog.started(:setup)
    watchdog.recovery_started
    watchdog.finished(first)
    watchdog.recovery_completed
    expect(watchdog.snapshot[:started_at]).to eq(100)
  end

  it 'does not clear a blocked operation on topology callbacks or an RPC receipt' do
    token = watchdog.started(:publish)
    watchdog.recovery_started
    watchdog.recovery_completed
    watchdog.rpc_succeeded
    clock.now = 1000
    expect(watchdog.snapshot).to include(started_at: 100.0, settling_until: nil)
    watchdog.finished(token)
    expect(watchdog.snapshot[:started_at]).to be_nil
  end

  it 'clears after 30 continuously restored idle seconds without traffic' do
    watchdog.recovery_started
    clock.now = 200
    watchdog.recovery_completed
    clock.now = 229.9
    expect(watchdog.snapshot[:started_at]).to eq(100)
    clock.now = 230
    expect(watchdog.snapshot[:started_at]).to be_nil
  end

  it 'clears immediately after a round trip in the restored generation' do
    watchdog.recovery_started
    watchdog.rpc_succeeded
    watchdog.recovery_completed
    expect(watchdog.snapshot[:started_at]).to eq(100)
    watchdog.rpc_succeeded
    expect(watchdog.snapshot[:started_at]).to be_nil
  end

  it 'does not overwrite a newer completed pass when an old timeout is re-raised' do
    token = watchdog.started(:channel)
    watchdog.operation_failed(token)
    watchdog.recovery_started
    watchdog.recovery_completed
    watchdog.finished(token, failed: true)
    expect(watchdog.snapshot[:ready]).to be(true)
    watchdog.rpc_succeeded
    expect(watchdog.snapshot[:started_at]).to be_nil
  end

  it 'allows a successful local setup retry and roundtrip without another recovery pass' do
    token = watchdog.started(:setup)
    watchdog.operation_failed(token)
    watchdog.finished(token, failed: true)
    retry_token = watchdog.started(:setup)
    watchdog.finished(retry_token)
    expect(watchdog.snapshot).to include(ready: true, started_at: 100.0)
    watchdog.rpc_succeeded
    expect(watchdog.snapshot[:started_at]).to be_nil
  end

  it 'keeps exhausted local setup failure unresolved without new success or a pass' do
    token = watchdog.started(:setup)
    watchdog.operation_failed(token)
    watchdog.finished(token, failed: true)
    clock.now = 1000
    expect(watchdog.snapshot).to include(ready: true, started_at: 100.0, settling_until: nil)
  end

  it 'allows successful work after failure to establish stable idle in a completed generation' do
    token = watchdog.started(:setup)
    watchdog.operation_failed(token)
    watchdog.finished(token, failed: true)
    clock.now = 200
    retry_token = watchdog.started(:setup)
    watchdog.finished(retry_token)
    clock.now = 230
    expect(watchdog.snapshot[:started_at]).to be_nil
  end

  it 'invalidates interim success on every distinct timeout under the same setup token' do
    token = watchdog.started(:setup)
    watchdog.operation_failed(token)
    channel = watchdog.started(:channel)
    watchdog.finished(channel)
    watchdog.operation_failed(token)
    watchdog.finished(token, failed: true)
    clock.now = 1000
    expect(watchdog.snapshot[:started_at]).to eq(100)
  end

  it 'does not use an old operation or RPC generation to erase a newer failure' do
    old_operation = watchdog.started(:publish)
    watchdog.recovery_started
    watchdog.recovery_completed
    current_operation = watchdog.started(:setup)
    watchdog.operation_failed(current_operation)
    watchdog.finished(current_operation, failed: true)
    watchdog.finished(old_operation)
    watchdog.rpc_succeeded(generation: 0)
    clock.now = 1000
    expect(watchdog.snapshot[:started_at]).to eq(100)
    watchdog.rpc_succeeded(generation: 1)
    expect(watchdog.snapshot[:started_at]).to be_nil
  end

  it 'allows one settling window and cancels it permanently on another failure' do
    watchdog.recovery_started
    clock.now = 1001
    watchdog.recovery_completed
    expect(watchdog.snapshot[:settling_until]).to eq(1031)
    clock.now = 1002
    watchdog.recovery_started
    expect(watchdog.snapshot[:settling_until]).to be_nil
    clock.now = 1003
    watchdog.recovery_completed
    expect(watchdog.snapshot).to include(started_at: 100.0, settling_until: nil)
  end

  it 'interrupts idle stability when a required operation starts' do
    watchdog.recovery_started
    watchdog.recovery_completed
    clock.now = 120
    token = watchdog.started(:setup)
    clock.now = 140
    watchdog.finished(token)
    clock.now = 169.9
    expect(watchdog.snapshot[:started_at]).to eq(100)
    clock.now = 170
    expect(watchdog.snapshot[:started_at]).to be_nil
  end
end
