# frozen_string_literal: true

require 'spec_helper'
require 'bunny'
require 'nodectld/console'
require 'nodectld/node_bunny'
require 'nodectld/console/server'
require 'timeout'

RSpec.describe NodeCtld::NodeBunny do
  let(:connection) do
    Bunny.new(continuation_timeout: 1).tap do |session|
      session.instance_variable_set(:@transport, transport)
      session.instance_variable_set(:@channel_id_allocator, Bunny::ChannelIdAllocator.new)
      allow(session).to receive(:open?).and_return(true)
    end
  end
  let(:transport) do
    instance_double(Bunny::Transport).tap do |t|
      allow(t).to receive(:send_frame)
    end
  end
  let(:node_bunny) do
    described_class.send(:allocate).tap do |instance|
      instance.instance_variable_set(:@connection, connection)
      watchdog = NodeCtld::AmqpWatchdog.new
      watchdog.ready
      instance.instance_variable_set(:@watchdog, watchdog)
      instance.instance_variable_set(:@channel_creation_mutex, Mutex.new)
      monitor = Monitor.new
      instance.instance_variable_set(:@connection_recovery_mutex, monitor)
      instance.instance_variable_set(:@connection_recovery_condition, monitor.new_cond)
      instance.instance_variable_set(:@connection_recovery_generation, 0)
      instance.instance_variable_set(:@connection_recovering, false)
      instance.instance_variable_set(:@timed_out_channels, [])

      connection.before_recovery_attempt_starts do
        instance.send(:connection_recovery_started)
      end
      connection.after_recovery_completed { instance.send(:connection_recovered) }
    end
  end

  it 'recovers the session and removes a channel whose open timed out' do
    channel_id = connection.next_channel_id
    channel = instance_double(Bunny::Channel, number: channel_id)
    open_ok = AMQ::Protocol::Channel::OpenOk.new(AMQ::Protocol::EMPTY_STRING)

    allow(connection).to receive(:create_channel) do
      connection.open_channel(channel)
    rescue ::Timeout::Error
      connection.handle_frame(channel_id, open_ok)
      raise
    end
    allow(connection).to receive(:close_transport) do
      connection.send(:notify_of_recovery_attempt_start)
      connection.send(:reset_continuations)
      connection.send(:notify_of_recovery_completion)
    end

    expect { node_bunny.create_channel }.to raise_error(::Timeout::Error)
    expect(connection).to have_received(:close_transport)
    expect(connection.instance_variable_get(:@channels)).to be_empty
    expect(connection.next_channel_id).to eq(channel_id)
    expect { connection.send(:wait_on_continuations) }.to raise_error(::Timeout::Error)
  end

  it 'does not turn an application error into an AMQP failure episode' do
    expect do
      node_bunny.required_operation(:setup) { raise ArgumentError, 'application input' }
    end.to raise_error(ArgumentError)
    expect(node_bunny.watchdog.snapshot[:started_at]).to be_nil
  end

  it 'excludes a timed-out channel from Bunny recovery and restores surviving channels' do
    node_bunny
    surviving_channel = Bunny::Channel.new(connection)
    recovered_channels = []
    open_ok = AMQ::Protocol::Channel::OpenOk.new(AMQ::Protocol::EMPTY_STRING)

    allow(transport).to receive_messages(host: 'broker.test', port: 5672)
    allow(connection).to receive(:create_channel) do
      connection.open_channel(Bunny::Channel.new(connection))
    end
    allow(connection).to receive(:sleep)
    allow(connection).to receive(:initialize_transport)
    allow(connection).to receive(:start) do
      connection.send(:reset_continuations)
      connection
    end
    allow(connection).to receive(:close_transport) do
      allow(transport).to receive(:send_frame) do |frame|
        recovered_channels << frame.channel
        connection.handle_frame(frame.channel, open_ok)
      end

      connection.handle_network_failure(IOError.new('closed stream'))
    end

    expect { node_bunny.create_channel }.to raise_error(::Timeout::Error)

    expect(recovered_channels).to eq([surviving_channel.number])
    expect(node_bunny.send(:registered_channels)).to eq([surviving_channel])
    expect(surviving_channel).to be_open
    expect(connection).not_to be_recovering_from_network_failure
    expect(node_bunny.instance_variable_get(:@connection_recovering)).to be(false)
    expect(node_bunny.instance_variable_get(:@connection_recovery_generation)).to eq(1)
  end

  it 'waits for channel recovery before publishing a required message' do
    exchange = instance_double(Bunny::Exchange)
    allow(exchange).to receive(:publish).and_return(:published)
    node_bunny
    connection.send(:notify_of_recovery_attempt_start)

    started = Queue.new
    publisher = Thread.new do
      started << true
      node_bunny.publish_wait(exchange, 'payload')
    end
    started.pop
    Timeout.timeout(1) { Thread.pass until publisher.status == 'sleep' }

    expect(node_bunny.watchdog.snapshot[:operations].map { |op| op[:kind] }).to eq([:publish])
    expect(node_bunny.watchdog.snapshot[:recovering]).to be(true)

    expect(exchange).not_to have_received(:publish)

    connection.send(:notify_of_recovery_completion)

    expect(Timeout.timeout(1) { publisher.value }).to eq(:published)
    expect(exchange).to have_received(:publish).with('payload').once
    expect(node_bunny.watchdog.snapshot[:operations]).to be_empty
  ensure
    publisher&.kill
  end

  it 'waits for channel recovery before publishing console output' do
    exchange = instance_double(Bunny::Exchange)
    allow(exchange).to receive(:publish).and_return(:published)
    allow(described_class).to receive(:instance).and_return(node_bunny)
    server = NodeCtld::Console::Server.allocate
    server.instance_variable_set(:@output_mutex, Mutex.new)
    server.instance_variable_set(:@output_exchange, exchange)
    connection.send(:notify_of_recovery_attempt_start)

    started = Queue.new
    publisher = Thread.new do
      started << true
      server.publish_output('payload', routing_key: 'session')
    end
    started.pop
    Timeout.timeout(1) { Thread.pass until publisher.status == 'sleep' }

    expect(exchange).not_to have_received(:publish)

    connection.send(:notify_of_recovery_completion)

    expect(Timeout.timeout(1) { publisher.value }).to eq(:published)
    expect(exchange).to have_received(:publish).with(
      'payload',
      routing_key: 'session'
    ).once
  ensure
    publisher&.kill
  end

  it 'drops a real closed-channel publication before the recovery callback without retrying' do
    channel = Bunny::Channel.new(connection)
    exchange = channel.default_exchange
    channel.connection_closed!
    allow(exchange).to receive(:publish).and_call_original

    expect(node_bunny.instance_variable_get(:@connection_recovering)).to be(false)
    expect(node_bunny.publish_drop(exchange, 'payload')).to be(false)
    expect(exchange).to have_received(:publish).with('payload').once
    expect(node_bunny.watchdog.snapshot[:started_at]).to be_nil

    gate = node_bunny.instance_variable_get(:@connection_recovery_mutex)
    expect(Thread.new do
      acquired = gate.try_enter
      gate.exit if acquired
      acquired
    end.value).to be(true)
  end

  it 'propagates unrelated optional-publish errors and releases the publisher gate' do
    exchange = instance_double(Bunny::Exchange)
    allow(exchange).to receive(:publish).and_raise(ArgumentError, 'invalid publication')

    expect { node_bunny.publish_drop(exchange, 'payload') }.to raise_error(ArgumentError, 'invalid publication')
    expect(exchange).to have_received(:publish).once

    gate = node_bunny.instance_variable_get(:@connection_recovery_mutex)
    expect(Thread.new do
      acquired = gate.try_enter
      gate.exit if acquired
      acquired
    end.value).to be(true)
  end

  it 'drops an optional message while channel recovery is in progress' do
    exchange = instance_double(Bunny::Exchange)
    allow(exchange).to receive(:publish)
    node_bunny
    connection.send(:notify_of_recovery_attempt_start)

    expect(node_bunny.publish_drop(exchange, 'payload')).to be(false)
    expect(exchange).not_to have_received(:publish)
  end

  it 'allows a publish write failure to start recovery on the publisher thread' do
    exchange = instance_double(Bunny::Exchange)
    allow(exchange).to receive(:publish) do
      connection.send(:notify_of_recovery_attempt_start)
      raise Bunny::ConnectionClosedError, 'spec frame'
    end

    expect(node_bunny.publish_drop(exchange, 'payload')).to be(false)
    expect(node_bunny.instance_variable_get(:@connection_recovering)).to be(true)
  end

  it 'does not begin channel recovery during an in-flight publish' do
    publish_started = Queue.new
    finish_publish = Queue.new
    exchange = instance_double(Bunny::Exchange)
    allow(exchange).to receive(:publish) do
      publish_started << true
      finish_publish.pop
      :published
    end

    publisher = Thread.new { node_bunny.publish_wait(exchange, 'payload') }
    Timeout.timeout(1) { publish_started.pop }
    snapshot = Timeout.timeout(1) { node_bunny.watchdog.snapshot }
    expect(snapshot[:operations].map { |op| op[:kind] }).to eq([:publish])
    recovery = Thread.new { connection.send(:notify_of_recovery_attempt_start) }

    expect(node_bunny.publish_drop(exchange, 'optional')).to be(false)
    expect(recovery).to be_alive

    finish_publish << true
    expect(Timeout.timeout(1) { publisher.value }).to eq(:published)
    Timeout.timeout(1) { recovery.join }
    expect(node_bunny.instance_variable_get(:@connection_recovering)).to be(true)
  ensure
    publisher&.kill
    recovery&.kill
  end
end
