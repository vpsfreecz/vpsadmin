# frozen_string_literal: true

require 'spec_helper'
require 'nodectld/watchdog_policy'

RSpec.describe NodeCtld::WatchdogPolicy do
  subject(:policy) { described_class.new(pid: 123, started_at: 90.0) }

  def snapshot(transaction: 100.0, amqp: 100.0)
    {
      pid: 123, stopping: false, start_monotonic: 91.0,
      last_transaction_check_monotonic: nil, last_transaction_progress_monotonic: transaction,
      amqp: { episode: amqp && 1, started_at: amqp, settling_until: nil, generation: 1 },
      watchdog_db: { state: 'unknown' }
    }
  end

  def observe(data, now: 1000.0, **options)
    policy.observe({ status: 'ok', response: data }, now:, **options)
  end

  def authorize(data, state: 'healthy', completed_at: 999.0, now: 1000.0)
    key = described_class.decision(data, now:, initial_progress: 90.0)[:key]
    data[:watchdog_db] = { episode: key, attempt: 1, state:, completed_at: }
    data
  end

  [[100.0, nil, ['transaction']], [1000.0, 100.0, ['amqp']],
   [100.0, 100.0, %w[transaction amqp]]].each do |transaction, amqp, reasons|
    it "authorizes one decision for #{reasons.join(',')} only with fresh SQL" do
      data = snapshot(transaction:, amqp:)
      expect(observe(data)).to have_attributes(action: :defer, reasons:, db_state: 'unknown')
      expect(observe(authorize(data))).to have_attributes(action: :restart, reasons:, db_state: 'healthy')
    end
  end

  %w[failed pending unknown overrun].each do |state|
    it "defers both overdue reasons for #{state} SQL without changing their ages" do
      data = authorize(snapshot, state:)
      expect(observe(data)).to have_attributes(action: :defer, db_state: state)
      data = authorize(data, completed_at: 1029.0, now: 1030.0)
      result = observe(data, now: 1030.0)
      expect(result).to have_attributes(action: :restart, reasons: %w[transaction amqp])
      expect(result.transaction.stale_for).to eq(930.0)
      expect(result.amqp.stale_for).to eq(930.0)
    end
  end

  it 'accepts successful reads at age zero and thirty, but rejects stale and future success' do
    data = snapshot
    [1000.0, 970.0].each do |completed_at|
      expect(observe(authorize(data, completed_at:))).to have_attributes(action: :restart)
    end
    [969.999, 1000.001, Float::NAN].each do |completed_at|
      expect(observe(authorize(data, completed_at:))).to have_attributes(action: :defer, db_state: 'stale')
    end
  end

  it 'waits the full functional deadline from fork when both explicit progress fields are nil' do
    data = snapshot(transaction: nil, amqp: nil)
    expect(observe(data, now: 989.999)).to have_attributes(action: :healthy, key: nil)
    result = observe(data, now: 990.0)
    expect(result).to have_attributes(action: :defer, reasons: ['transaction'])
    expect(result.key[2]).to eq(['initial', 90.0])
  end

  it 'uses the older-client check timestamp when explicit progress is nil' do
    data = snapshot(transaction: nil, amqp: nil)
    data[:last_transaction_check_monotonic] = 100.0
    expect(observe(authorize(data))).to have_attributes(action: :restart, reasons: ['transaction'])
  end

  it 'does not probe or stop healthy or intentionally paused progress with idle AMQP' do
    expect(observe(snapshot(transaction: 999.0, amqp: nil))).to have_attributes(action: :healthy, key: nil)
  end

  it 'settles only AMQP while the overdue transaction still requires SQL' do
    data = snapshot
    data[:amqp][:settling_until] = 1001.0
    result = observe(authorize(data))
    expect(result).to have_attributes(action: :restart, reasons: ['transaction'])
    expect(result.key.last).to be_nil
  end

  it 'does not invalidate continuously blocked work merely because recovery generation advanced' do
    data = authorize(snapshot)
    original_key = observe(data).key
    data[:amqp][:generation] += 1
    expect(observe(data)).to have_attributes(action: :restart, key: original_key)
  end

  it 'rejects obsolete SQL when either reason recovers, starts anew or enters settlement' do
    changes = [
      ->(data) { data[:last_transaction_progress_monotonic] = 1000.0 },
      ->(data) { data[:amqp].merge!(episode: nil, started_at: nil) },
      ->(data) { data[:amqp][:episode] = 2 },
      ->(data) { data[:amqp][:started_at] = 900.0 },
      ->(data) { data[:amqp][:settling_until] = 1001.0 }
    ]
    changes.each do |change|
      data = authorize(snapshot)
      change.call(data)
      expect(observe(data)).to have_attributes(action: :defer, db_state: 'unknown')
    end
    data = authorize(snapshot)
    data[:last_transaction_progress_monotonic] = 1000.0
    data[:amqp].merge!(episode: nil, started_at: nil)
    expect(observe(data)).to have_attributes(action: :healthy, key: nil)
  end

  it 'rejects a replaced attempt during the read-only follow-up' do
    data = authorize(snapshot)
    expected_probe = [data[:watchdog_db][:episode], 1]
    data[:watchdog_db][:attempt] = 2
    expect(observe(data, expected_probe:)).to have_attributes(action: :defer, db_state: 'unknown')
  end

  it 'expires no-status startup from fork with no database prerequisite' do
    expect(policy.observe(nil, now: 989.999)).to have_attributes(action: :unavailable)
    expect(policy.observe(nil, now: 990.0)).to have_attributes(action: :restart, reasons: ['control_unavailable'])
  end

  it 'starts loss-of-control timing at last valid reply after long SQL deferral' do
    data = authorize(snapshot, state: 'failed')
    expect(observe(data, now: 5000.0)).to have_attributes(action: :defer)
    expect(policy.observe(nil, now: 5001.0)).to have_attributes(action: :unavailable)
    expect(policy.observe(nil, now: 5899.999)).to have_attributes(action: :unavailable)
    expect(policy.observe(nil, now: 5900.0)).to have_attributes(action: :restart, reasons: ['control_unavailable'])
    expect(observe(data, now: 5901.0)).to have_attributes(action: :defer)
    expect(policy.observe(nil, now: 6000.0)).to have_attributes(action: :unavailable)
  end

  it 'does not refresh control liveness for malformed, missing or foreign metadata' do
    malformed = [nil, {}, snapshot.merge(pid: 124), snapshot.merge(start_monotonic: Float::NAN),
                 snapshot.merge(amqp: {}), snapshot.merge(last_transaction_progress_monotonic: 'bad'),
                 snapshot.merge(watchdog_db: nil)]
    %i[last_transaction_progress_monotonic last_transaction_check_monotonic amqp watchdog_db].each do |field|
      malformed << snapshot.reject { |key, _| key == field }
    end
    malformed.each do |data|
      expect(observe(data, now: 989.0)).to have_attributes(action: :unavailable)
    end
    expect(policy.observe(nil, now: 990.0)).to have_attributes(action: :restart)
  end

  it 'cancels functional authorization during explicit child shutdown' do
    data = authorize(snapshot).merge(stopping: true)
    expect(observe(data)).to have_attributes(action: :stopping, key: nil, reasons: [])
  end

  it 'pins the daemon incarnation after the first valid reply' do
    observe(snapshot(transaction: nil, amqp: nil), now: 100.0)
    foreign = snapshot.merge(start_monotonic: 92.0)
    expect(observe(foreign, now: 1000.0)).to have_attributes(action: :restart, reasons: ['control_unavailable'])
  end
end
