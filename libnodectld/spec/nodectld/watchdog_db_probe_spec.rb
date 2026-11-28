# frozen_string_literal: true

require 'spec_helper'
require 'nodectld/config'
require 'nodectld/watchdog_db_probe'
require 'nodectld/watchdog_policy'

RSpec.describe NodeCtld::WatchdogDbProbe do
  subject(:probe) do
    described_class.new(config: -> { settings.current }, client:, clock: -> { clock.now }, spawn: ->(&block) { jobs << block })
  end

  let(:settings) { Struct.new(:current).new({ hosts: %w[a b], user: 'node', pass: 'secret', name: 'vpsadmin' }) }

  let(:clock) { Struct.new(:now).new(100.0) }
  let(:client) { class_double(Mysql2::Client) }
  let(:connection) { instance_double(Mysql2::Client, query: [], close: nil) }
  let(:jobs) { [] }

  def config = settings.current

  before { allow(client).to receive(:new).and_return(connection) }

  it 'returns immediately and starts only one independent table read' do
    pending = probe.snapshot(episode: 1, request: true)
    expect(pending).to include(state: :pending, episode: 1, attempt: 1)
    probe.snapshot(episode: 1, request: true)
    expect(jobs.size).to eq(1)
    expect(client).not_to have_received(:new)
    jobs.shift.call
    expect(connection).to have_received(:query).with('SELECT 1 FROM transactions LIMIT 1')
    expect(connection).to have_received(:close)
    expect(probe.snapshot(episode: 1)).to include(state: :healthy, completed_at: 100.0)
  end

  it 'consumes fresh same-episode success before scheduling a newer attempt' do
    probe.snapshot(episode: 1, request: true)
    jobs.shift.call
    clock.now = 130
    expect(probe.snapshot(episode: 1, request: true)[:state]).to eq(:healthy)
    expect(jobs).to be_empty
    expect(probe.snapshot(episode: 2, request: true)).to include(state: :pending, episode: 2, attempt: 2)
  end

  it 'expires old success and immediately makes the newer attempt ineligible' do
    probe.snapshot(episode: 1, request: true)
    jobs.shift.call
    clock.now = 130.01
    expect(probe.snapshot(episode: 1, request: true)).to include(state: :pending, attempt: 2)
  end

  it 'discards late success without replacing an overrun in-flight thread' do
    probe.snapshot(episode: 1, request: true)
    clock.now = 110
    expect(probe.snapshot(episode: 1, request: true)[:state]).to eq(:overrun)
    expect(jobs.size).to eq(1)
    jobs.shift.call
    expect(probe.snapshot(episode: 1)[:state]).to eq(:overrun)
    expect(connection).not_to have_received(:query)
  end

  it 'closes a connection whose native query overruns and rejects its success' do
    allow(connection).to receive(:query) { clock.now = 111 }
    probe.snapshot(episode: 1, request: true)
    jobs.shift.call
    expect(probe.snapshot(episode: 1)[:state]).to eq(:overrun)
    expect(connection).to have_received(:close)
  end

  it 'uses a finite host pass, rotates its start, and sanitizes failures' do
    allow(client).to receive(:new).and_raise(Mysql2::Error, 'secret server credentials')
    probe.snapshot(episode: 1, request: true)
    jobs.shift.call
    expect(client).to have_received(:new).with(hash_including(host: 'a', connect_timeout: 3)).ordered
    expect(client).to have_received(:new).with(hash_including(host: 'b')).ordered
    expect(probe.snapshot(episode: 1)).to include(state: :failed, error: :connection)
    expect(probe.snapshot(episode: 1).to_s).not_to include('secret')
    probe.snapshot(episode: 1, request: true)
    expect(jobs.size).to eq(1)
    jobs.shift.call
    expect(client).to have_received(:new).with(hash_including(host: 'b')).twice
  end

  it 'invalidates cached success on read-only status and probes replacement settings' do
    probe.snapshot(episode: 1, request: true)
    jobs.shift.call
    replacement = config.merge(hosts: ['replacement'], user: 'new-user', pass: 'new-secret', name: 'new-db')
    settings.current = replacement
    expect(probe.snapshot(episode: 1)).to eq(state: :unknown)
    expect(jobs).to be_empty
    allow(client).to receive(:new).and_raise(Mysql2::Error, 'new-secret')
    expect(probe.snapshot(episode: 1, request: true)).to include(attempt: 2, state: :pending)
    jobs.shift.call
    failed = probe.snapshot(episode: 1)
    expect(failed).to include(state: :failed, attempt: 2)
    expect(failed.keys).to contain_exactly(:attempt, :episode, :state, :started_at, :completed_at, :error)
    expect(failed.to_s).not_to include('replacement', 'new-user', 'new-secret', 'new-db')
    allow(client).to receive(:new).and_return(connection)
    probe.snapshot(episode: 1, request: true)
    jobs.shift.call
    expect(probe.snapshot(episode: 1)).to include(state: :healthy, attempt: 3)
    expected = { host: 'replacement', username: 'new-user', password: 'new-secret', database: 'new-db' }
    expect(client).to have_received(:new).with(hash_including(expected)).twice
  end

  it 'retains the invalidated in-flight slot, discards late A success and starts B only afterward' do
    first = probe.snapshot(episode: 1, request: true)
    settings.current = config.merge(hosts: ['replacement'])
    clock.now = 111.0
    expect(probe.snapshot(episode: 1, request: true)).to eq(state: :unknown)
    expect(jobs.size).to eq(1)
    jobs.shift.call
    expect(probe.snapshot(episode: 1)).to eq(state: :unknown)
    expect(connection).not_to have_received(:query)
    next_attempt = probe.snapshot(episode: 1, request: true)
    expect(next_attempt).to include(state: :pending, attempt: first[:attempt] + 1)
    jobs.shift.call
    expect(probe.snapshot(episode: 1)).to include(state: :healthy, attempt: 2)
  end

  it 'rejects A completion while B is selected even without an intervening status read' do
    probe.snapshot(episode: 1, request: true)
    settings.current = config.merge(hosts: ['replacement'])
    jobs.shift.call
    expect(probe.snapshot(episode: 1)).to eq(state: :unknown)
    expect(probe.snapshot(episode: 1, request: true)).to include(attempt: 2, state: :pending)
  end

  it 'detaches worker hosts and connection values from mutable caller storage' do
    config[:hosts] = config[:hosts].map(&:dup)
    config[:user] = config[:user].dup
    original_hosts = config[:hosts].map(&:dup)
    original_user = config[:user].dup
    probe.snapshot(episode: 1, request: true)
    config[:hosts].first.replace('changed-host')
    config[:hosts] << 'extra-host'
    config[:user].replace('changed-user')
    jobs.shift.call
    expect(client).to have_received(:new).with(hash_including(host: original_hosts.first, username: original_user))
  end

  it 'makes busy or missing current configuration unknown without launching or releasing a running worker' do
    probe.snapshot(episode: 1, request: true)
    previous = config
    settings.current = nil
    expect(probe.snapshot(episode: 1, request: true)).to eq(state: :unknown)
    expect(jobs.size).to eq(1)
    settings.current = previous
    expect(probe.snapshot(episode: 1, request: true)).to eq(state: :unknown)
    jobs.shift.call
    expect(probe.snapshot(episode: 1)).to eq(state: :unknown)
    expect(probe.snapshot(episode: 1, request: true)).to include(state: :pending, attempt: 2)
  end

  it 'defers cached success while the actual config mutex is busy, even before reload callbacks run' do
    app_config = NodeCtld::AppConfig.new('/unused-watchdog-config')
    app_config.instance_variable_set(:@cfg, { db: config })
    instance = described_class.new(config: -> { app_config.try_db_config }, client:, clock: -> { clock.now },
                                   spawn: ->(&block) { jobs << block })
    instance.snapshot(episode: 1, request: true)
    jobs.shift.call
    expect(instance.snapshot(episode: 1)[:state]).to eq(:healthy)
    app_config.sync do
      app_config.instance_variable_set(:@cfg, { db: config.merge(hosts: ['new']) })
      expect(instance.snapshot(episode: 1, request: true)).to eq(state: :unknown)
      expect(jobs).to be_empty
    end
    expect(instance.snapshot(episode: 1, request: true)).to include(state: :pending, attempt: 2)
  end

  it 'never imports a prior decision success after config replacement and recovery' do
    probe.snapshot(episode: 1, request: true)
    jobs.shift.call
    settings.current = config.merge(hosts: ['replacement'])
    expect(probe.snapshot(episode: nil)).to eq(state: :unknown)
    expect(probe.snapshot(episode: 2, request: true)).to include(attempt: 2, episode: 2)
    jobs.shift.call
    clock.now = 131.0
    expect(probe.snapshot(episode: 2, request: true)).to include(attempt: 3, state: :pending)
  end

  it 'authorizes still-aged reasons only after replacement SQL fails then succeeds' do
    clock.now = 1000.0
    policy = NodeCtld::WatchdogPolicy.new(pid: 123, started_at: 90.0)
    data = { pid: 123, stopping: false, start_monotonic: 91.0,
             last_transaction_check_monotonic: nil, last_transaction_progress_monotonic: 100.0,
             amqp: { episode: 1, started_at: 100.0, settling_until: nil } }
    key = NodeCtld::WatchdogPolicy.decision(data, now: clock.now, initial_progress: 90.0)[:key]
    probe.snapshot(episode: key, request: true)
    jobs.shift.call
    settings.current = config.merge(hosts: ['replacement'])
    data[:watchdog_db] = probe.snapshot(episode: key)
    expect(policy.observe({ status: 'ok', response: data }, now: clock.now).action).to eq(:defer)
    allow(client).to receive(:new).and_raise(Mysql2::Error, 'sanitized')
    probe.snapshot(episode: key, request: true)
    jobs.shift.call
    data[:watchdog_db] = probe.snapshot(episode: key)
    expect(policy.observe({ status: 'ok', response: data }, now: clock.now).db_state).to eq('failed')
    clock.now = 1030.0
    allow(client).to receive(:new).and_return(connection)
    probe.snapshot(episode: key, request: true)
    jobs.shift.call
    data[:watchdog_db] = probe.snapshot(episode: key)
    result = policy.observe({ status: 'ok', response: data }, now: clock.now)
    expect(result).to have_attributes(action: :restart, reasons: %w[transaction amqp])
    expect(result.transaction.stale_for).to eq(930.0)
    expect(result.amqp.stale_for).to eq(930.0)
  end

  it 'does not start another native phase with too little eligibility budget' do
    allow(client).to receive(:new) {
      clock.now = 108
      connection
    }
    probe.snapshot(episode: 1, request: true)
    jobs.shift.call
    expect(connection).not_to have_received(:query)
    expect(connection).to have_received(:close)
    expect(probe.snapshot(episode: 1)[:state]).to eq(:failed)
  end
end
