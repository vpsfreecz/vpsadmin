# frozen_string_literal: true

require 'spec_helper'
require 'nodectld/watchdog_db_probe'

RSpec.describe NodeCtld::WatchdogDbProbe do
  subject(:probe) do
    described_class.new(config:, client:, clock: -> { clock.now }, spawn: ->(&block) { jobs << block })
  end

  let(:clock) { Struct.new(:now).new(100.0) }
  let(:client) { class_double(Mysql2::Client) }
  let(:connection) { instance_double(Mysql2::Client, query: [], close: nil) }
  let(:jobs) { [] }
  let(:config) { { hosts: %w[a b], user: 'node', pass: 'secret', name: 'vpsadmin' } }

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
