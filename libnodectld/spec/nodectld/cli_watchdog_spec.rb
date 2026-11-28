# frozen_string_literal: true

require 'spec_helper'
require 'socket'
require 'timeout'
require_relative '../../../nodectld/lib/nodectld/cli'

RSpec.describe NodeCtld::Cli do
  subject(:cli) { described_class.allocate }

  describe '#run_watchdog' do
    [
      [{ last_transaction_progress_monotonic: 95.0, last_transaction_check_monotonic: 12.0 }, 95.0],
      [{ last_transaction_check_monotonic: 12.0 }, 12.0],
      [{}, nil]
    ].each do |response, expected_check|
      it "uses the available progress timestamp from #{response.inspect}" do
        watchdog_cli = described_class.allocate
        queue = instance_double(OsCtl::Lib::Queue)
        allow(queue).to receive(:pop).and_return(nil, :stop)
        watchdog_cli.instance_variable_set(:@watchdog_queue, queue)
        state = instance_double(NodeCtld::TransactionWatchdog)
        allow(NodeCtld::TransactionWatchdog).to receive(:new).and_return(state)
        allow(state).to receive(:observe).and_return(NodeCtld::TransactionWatchdog::Result.new)
        allow(watchdog_cli).to receive_messages(
          monotonic_now: 100.0,
          get_daemon_response: { status: 'ok', response: }
        )

        watchdog_cli.send(:run_watchdog, 123, daemon_started_at: 1.0)

        expect(state).to have_received(:observe).with(now: 100.0, last_check: expected_check)
      end
    end

    it 'uses the existing process stop path for an overdue DB-eligible AMQP block' do
      watchdog_cli = described_class.allocate
      queue = instance_double(OsCtl::Lib::Queue)
      allow(queue).to receive(:pop).and_return(nil, :stop)
      watchdog_cli.instance_variable_set(:@watchdog_queue, queue)
      response = {
        status: 'ok', response: {
          start_monotonic: 90, last_transaction_progress_monotonic: 1000,
          amqp: { episode: 1, started_at: 100 },
          amqp_db: { state: 'healthy', episode: 1, completed_at: 999 }
        }
      }
      allow(watchdog_cli).to receive_messages(monotonic_now: 1000, get_daemon_response: response, stop_daemon: nil)

      watchdog_cli.send(:run_watchdog, 123, daemon_started_at: 100)

      expect(watchdog_cli).to have_received(:stop_daemon).with(123).once
      expect(watchdog_cli.instance_variable_get(:@stop)).to be(true)
    end

    it 'keeps the transaction watchdog restart independent of failed DB authorization' do
      watchdog_cli = described_class.allocate
      queue = instance_double(OsCtl::Lib::Queue)
      allow(queue).to receive(:pop).and_return(nil, :stop)
      watchdog_cli.instance_variable_set(:@watchdog_queue, queue)
      allow(watchdog_cli).to receive_messages(
        monotonic_now: 1000,
        get_daemon_response: {
          status: 'ok', response: { last_transaction_progress_monotonic: 100, amqp_db: { state: 'failed' } }
        },
        stop_daemon: nil
      )

      watchdog_cli.send(:run_watchdog, 123, daemon_started_at: 100)

      expect(watchdog_cli).to have_received(:stop_daemon).with(123).once
    end

    [true, false].each do |completed|
      it "reads a fast probe once with status latency, completed=#{completed}, without moving ordinary ticks" do
        watchdog_cli = described_class.allocate
        clock = Struct.new(:now).new(970.0)
        waits = []
        queue = instance_double(OsCtl::Lib::Queue)
        allow(queue).to receive(:pop) do |timeout:|
          waits << timeout
          clock.now += timeout
          :stop if waits.size == 3
        end
        watchdog_cli.instance_variable_set(:@watchdog_queue, queue)
        allow(watchdog_cli).to receive(:monotonic_now) { clock.now }
        allow(watchdog_cli).to receive(:stop_daemon)
        started_at = nil
        calls = []
        allow(watchdog_cli).to receive(:get_daemon_response) do |_command, params: {}|
          calls << params
          clock.now += 1 # Nonzero local status latency is part of freshness.
          probe = { state: 'unknown' }
          if params[:verify_amqp] == 1
            started_at = clock.now
            probe = { state: 'pending', episode: 1, attempt: 1, started_at: }
          elsif params.has_key?(:verify_amqp)
            probe = { state: completed ? 'healthy' : 'pending', episode: 1,
                      attempt: 1, started_at:, completed_at: started_at + 0.001 }
          end
          { status: 'ok', response: { start_monotonic: 90, last_transaction_progress_monotonic: clock.now,
                                      amqp: { episode: 1, started_at: 100 }, amqp_db: probe } }
        end

        watchdog_cli.send(:run_watchdog, 123, daemon_started_at: 90)

        expect(calls).to eq([{}, { verify_amqp: 1 }, { verify_amqp: nil }])
        if completed
          expect(waits).to eq([30, 10])
          expect(watchdog_cli).to have_received(:stop_daemon).with(123).once
        else
          expect(waits).to eq([30, 10, 19])
          expect(watchdog_cli).not_to have_received(:stop_daemon)
        end
      end
    end
  end

  describe '#get_daemon_response' do
    it 'uses one deadline for the greeting and command response' do
      cli_class = Class.new(described_class) do
        attr_reader :deadlines

        def monotonic_now
          100.0
        end

        def remote_receive(_sock, deadline:)
          @deadlines ||= []
          @deadlines << deadline
          @deadlines.length == 1 ? { version: '1.0' } : { status: 'ok', response: {} }
        end
      end
      deadline_cli = cli_class.allocate
      sock = instance_double(UNIXSocket, puts: nil, close: nil)
      allow(UNIXSocket).to receive(:new).and_return(sock)

      expect(deadline_cli.send(:get_daemon_response, :watchdog_status)).to eq(
        status: 'ok',
        response: {}
      )
      expect(deadline_cli.deadlines).to eq([110.0, 110.0])
      expect(sock).to have_received(:puts).with(
        { command: :watchdog_status, params: {} }.to_json
      )
    end
  end

  describe '#amqp_watchdog_restart?' do
    let(:watchdog_cli) { described_class.allocate }
    let(:state) { NodeCtld::TransactionWatchdog.new(started_at: 100.0) }
    let(:amqp) { { episode: 1, started_at: 100.0, settling_until: nil } }
    let(:db) { { state: 'healthy', episode: 1, completed_at: 999.0 } }
    let(:response) { { status: 'ok', response: { start_monotonic: 90, amqp:, amqp_db: db } } }

    before do
      allow(watchdog_cli).to receive(:monotonic_now).and_return(1000.0)
      allow(watchdog_cli).to receive(:get_daemon_response).with(:watchdog_status, params: { verify_amqp: 1 }).and_return(response)
    end

    it 'requires an overdue block and a fresh independent read for that episode' do
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response)).to be(true)
      expect(watchdog_cli).not_to have_received(:get_daemon_response)
    end

    %w[failed pending unknown overrun].each do |health|
      it "suppresses the AMQP reason when DB health is #{health}" do
        db[:state] = health
        expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response)).to be(false)
      end
    end

    it 'rejects stale success, another episode and unavailable status' do
      db[:completed_at] = 969
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response)).to be(false)
      db[:completed_at] = 999
      db[:episode] = 2
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response)).to be(false)
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, nil)).to be(false)
    end

    it 'preserves the original deadline through DB failure without a new grace' do
      db[:state] = 'failed'
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response)).to be(false)
      allow(watchdog_cli).to receive(:monotonic_now).and_return(1030)
      db.merge!(state: 'healthy', completed_at: 1029)
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response)).to be(true)
    end

    it 'rechecks recovery after DB verification and honors one settling interval' do
      amqp[:settling_until] = 1001
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response)).to be(false)
      expect(watchdog_cli).not_to have_received(:get_daemon_response)
      amqp[:settling_until] = nil
      db[:state] = 'pending'
      allow(watchdog_cli).to receive(:get_daemon_response).and_return(status: 'ok', response: { amqp: { episode: nil } })
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response)).to be(false)
    end

    it 'never starts a DB probe for a healthy idle connection' do
      amqp.merge!(episode: nil, started_at: nil)
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response)).to be(false)
      expect(watchdog_cli).not_to have_received(:get_daemon_response)
    end

    it 'rejects verification from another daemon even when episode numbers match' do
      other_daemon = { status: 'ok', response: response[:response].merge(start_monotonic: 91, amqp_db: db.merge(state: 'healthy')) }
      db[:state] = 'pending'
      allow(watchdog_cli).to receive(:get_daemon_response).and_return(other_daemon)
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response)).to be(false)
    end

    it 'binds an early read to the same attempt and never starts another probe' do
      db[:attempt] = 2
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response, verify: false,
                                                                         expected_probe: [90, 1, 1])).to be(false)
      expect(watchdog_cli).not_to have_received(:get_daemon_response)
    end

    it 'rechecks the oldest current operation even when the DB result belongs to an older block' do
      verified = { status: 'ok', response: response[:response].merge(
        amqp: amqp.merge(started_at: 900), amqp_db: db.merge(state: 'healthy')
      ) }
      db[:state] = 'pending'
      allow(watchdog_cli).to receive(:get_daemon_response).and_return(verified)
      expect(watchdog_cli.send(:amqp_watchdog_restart?, state, response)).to be(false)
    end
  end

  describe '#remote_receive' do
    it 'reads one JSON response line' do
      reader, writer = Socket.pair(:UNIX, :STREAM, 0)
      writer.write("{\"status\":\"ok\",\"response\":{}}\n")

      deadline = cli.send(:monotonic_now) + 1
      expect(cli.send(:remote_receive, reader, deadline:)).to eq(
        status: 'ok',
        response: {}
      )
    ensure
      reader&.close
      writer&.close
    end

    it 'times out when remote control does not respond' do
      reader, writer = Socket.pair(:UNIX, :STREAM, 0)

      expect do
        cli.send(:remote_receive, reader, deadline: cli.send(:monotonic_now))
      end.to raise_error(Timeout::Error, /remote control timed out/)
    ensure
      reader&.close
      writer&.close
    end
  end
end
