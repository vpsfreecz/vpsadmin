# frozen_string_literal: true

require 'spec_helper'
require 'socket'
require 'timeout'
require_relative '../../../nodectld/lib/nodectld/cli'

RSpec.describe NodeCtld::Cli do
  let(:cli) { described_class.allocate }

  def watchdog_snapshot(transaction: 100.0, amqp: 100.0, state: 'healthy', now: 1000.0, attempt: 1)
    data = { pid: 123, stopping: false, start_monotonic: 91.0,
             last_transaction_progress_monotonic: transaction, last_transaction_check_monotonic: nil,
             amqp: { episode: amqp && 1, started_at: amqp, settling_until: nil }, watchdog_db: {} }
    key = NodeCtld::WatchdogPolicy.decision(data, now:, initial_progress: 90.0)[:key]
    data[:watchdog_db] = { state:, episode: key, attempt:, completed_at: now - 1 }
    { status: 'ok', response: data }
  end

  def run_watchdog_checks(ticks: 1, initial: 970.0, wake_delays: [], &status)
    clock = Struct.new(:now).new(initial)
    queue = instance_double(OsCtl::Lib::Queue)
    waits = []
    messages = []
    cli.instance_variable_set(:@daemon_pid, 123)
    cli.instance_variable_set(:@watchdog_queue, queue)
    allow(cli).to receive(:monotonic_now) { clock.now }
    allow(cli).to receive(:stop_daemon)
    allow(cli).to receive(:log) { |message| messages << message }
    allow(queue).to receive(:pop) do |timeout:|
      waits << timeout
      clock.now += timeout + (wake_delays.shift || 0)
      :stop if waits.size > ticks
    end
    allow(cli).to receive(:get_daemon_response) do |_command, params: {}|
      status.call(params, clock)
    end
    cli.send(:run_watchdog, 123, daemon_started_at: 90.0)
    [waits, messages]
  end

  describe '#run_watchdog' do
    it 'stops once for both overdue reasons with one fresh successful SQL read' do
      _, messages = run_watchdog_checks { watchdog_snapshot }
      expect(cli).to have_received(:stop_daemon).with(123).once
      expect(messages).to include('Watchdog: restart reasons=transaction,amqp db=healthy')
    end

    it 'defers transaction expiry on failed SQL while responsive status keeps control alive' do
      _, messages = run_watchdog_checks(ticks: 35) do |_params, clock|
        watchdog_snapshot(amqp: nil, state: 'failed', now: clock.now)
      end
      expect(cli).not_to have_received(:stop_daemon)
      expect(messages).to include('Watchdog: deferred reasons=transaction db=failed')
      expect(messages.grep(/deferred reasons=transaction db=failed/).size).to eq(1)
    end

    it 'does not stop immediately on one control failure after long functional deferral' do
      calls = 0
      run_watchdog_checks(ticks: 35) do |_params, clock|
        calls += 1
        raise Timeout::Error if calls == 69

        watchdog_snapshot(state: 'failed', now: clock.now)
      end
      expect(cli).not_to have_received(:stop_daemon)
    end

    it 'uses the independent startup control deadline without SQL or a socket' do
      _, messages = run_watchdog_checks(ticks: 30, initial: 90.0) { raise Errno::ENOENT }
      expect(cli).to have_received(:stop_daemon).with(123).once
      expect(messages).to include('Watchdog: restart reasons=control_unavailable')
      expect(messages.grep(/db=healthy/)).to be_empty
    end

    [true, false].each do |completed|
      it "reads a newly scheduled probe once without moving ordinary ticks, completed=#{completed}" do
        started_at = nil
        calls = []
        waits, = run_watchdog_checks(ticks: 2) do |params, clock|
          calls << params
          clock.now += 1
          response = watchdog_snapshot(transaction: clock.now, state: 'unknown', now: clock.now)
          db = response[:response][:watchdog_db]
          db.delete(:attempt) if calls.size == 1
          if params[:verify_watchdog]
            started_at = clock.now
            db.merge!(state: 'pending', started_at:)
          elsif calls.size == 3
            db.merge!(state: completed ? 'healthy' : 'pending', started_at:, completed_at: started_at + 0.001)
          end
          response
        end
        key = [123, 91.0, nil, [1, 100.0]]
        expect(calls).to eq([{}, { verify_watchdog: key }, {}])
        if completed
          expect(waits).to eq([30, 10])
          expect(cli).to have_received(:stop_daemon).with(123).once
        else
          expect(waits).to eq([30, 10, 19])
          expect(cli).not_to have_received(:stop_daemon)
        end
      end
    end

    it 'does not use cached authorization after a diagnostic control exchange fails' do
      allow(cli).to receive(:log_watchdog_debug).and_return(false)
      run_watchdog_checks do
        watchdog_snapshot(transaction: 190.0) # Transaction debug is due; AMQP is overdue.
      end
      expect(cli).not_to have_received(:stop_daemon)
    end

    it 'rechecks progress and recovery after diagnostic I/O before accepting SQL' do
      allow(cli).to receive(:log_watchdog_debug).and_return(true)
      calls = 0
      run_watchdog_checks do
        calls += 1
        if calls == 1
          watchdog_snapshot(transaction: 190.0)
        else
          watchdog_snapshot(transaction: 1000.0, amqp: nil)
        end
      end
      expect(cli).not_to have_received(:stop_daemon)
      expect(calls).to eq(2)
    end

    it 'gives an ordinary tick priority when its probe follow-up is also due' do
      calls = []
      waits, = run_watchdog_checks(ticks: 2, wake_delays: [0, 30]) do |params, clock|
        calls << params
        response = watchdog_snapshot(transaction: clock.now, state: 'unknown', now: clock.now)
        db = response[:response][:watchdog_db]
        db.delete(:attempt) if calls.size == 1
        if params[:verify_watchdog]
          db.merge!(state: 'pending', attempt: 1, started_at: clock.now)
        end
        response
      end
      expect(waits.first(2)).to eq([30, 10])
      expect(calls.count { |params| params.has_key?(:verify_watchdog) }).to eq(2)
      expect(cli).not_to have_received(:stop_daemon)
    end

    it 'records a completed failed read before scheduling the next pending attempt' do
      calls = 0
      _, messages = run_watchdog_checks do |_params, clock|
        calls += 1
        response = watchdog_snapshot(state: calls == 1 ? 'failed' : 'pending', now: clock.now, attempt: calls)
        response[:response][:watchdog_db][:started_at] = clock.now
        response
      end
      failed = messages.index('Watchdog: deferred reasons=transaction,amqp db=failed')
      pending = messages.index('Watchdog: deferred reasons=transaction,amqp db=pending')
      expect(failed).to be < pending
      expect(cli).not_to have_received(:stop_daemon)
    end

    it 'leaves stop ownership with explicit shutdown or an exited child' do
      cli.instance_variable_set(:@stop, true)
      run_watchdog_checks { raise 'status must not be read' }
      expect(cli).not_to have_received(:stop_daemon)
      cli.instance_variable_set(:@stop, false)
      run_watchdog_checks do
        cli.instance_variable_set(:@daemon_pid, nil)
        watchdog_snapshot
      end
      expect(cli).not_to have_received(:stop_daemon)
      cli.instance_variable_set(:@daemon_pid, 123)
      run_watchdog_checks do
        cli.instance_variable_set(:@stop, true)
        watchdog_snapshot
      end
      expect(cli).not_to have_received(:stop_daemon)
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

  describe '#watchdog_authorization' do
    let(:policy) { NodeCtld::WatchdogPolicy.new(pid: 123, started_at: 90.0) }

    before do
      allow(cli).to receive(:monotonic_now).and_return(1000.0)
      allow(cli).to receive(:log)
    end

    it 'rejects recovery of either reason during SQL verification and retries survivors next tick' do
      [[:transaction], [:amqp], %i[transaction amqp]].each do |recovered|
        response = watchdog_snapshot(state: 'unknown')
        observed = policy.observe(response, now: 1000.0)
        verified = watchdog_snapshot
        verified[:response][:last_transaction_progress_monotonic] = 1000.0 if recovered.include?(:transaction)
        verified[:response][:amqp].merge!(episode: nil, started_at: nil) if recovered.include?(:amqp)
        allow(cli).to receive(:get_daemon_response).and_return(verified)
        expect(cli.send(:watchdog_authorization, policy, observed, request: true)).to be_nil
      end
    end

    it 'discards SQL authorization when verification is unavailable, foreign or actively draining' do
      [nil, watchdog_snapshot.tap { |response| response[:response][:pid] = 124 },
       watchdog_snapshot.tap { |response| response[:response][:stopping] = true }].each do |verified|
        observed = policy.observe(watchdog_snapshot(state: 'unknown'), now: 1000.0)
        allow(cli).to receive(:get_daemon_response).and_return(verified)
        expect(cli.send(:watchdog_authorization, policy, observed, request: true)).to be_nil
      end
    end

    it 'never schedules a new probe on a read-only follow-up with a replaced attempt' do
      response = watchdog_snapshot(attempt: 2)
      key = response[:response][:watchdog_db][:episode]
      observed = policy.observe(response, now: 1000.0, expected_probe: [key, 1])
      allow(cli).to receive(:get_daemon_response)
      expect(cli.send(:watchdog_authorization, policy, observed, request: false, expected_probe: [key, 1])).to be_nil
      expect(cli).not_to have_received(:get_daemon_response)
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
