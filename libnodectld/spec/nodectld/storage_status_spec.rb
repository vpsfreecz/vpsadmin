# frozen_string_literal: true

class StorageStatusSpecExchange
  def marker; end
end

class StorageStatusSpecChannel
  def direct(_name); end
end

RSpec.describe NodeCtld::StorageStatus do
  before do
    exchange = instance_double(StorageStatusSpecExchange)
    channel = instance_double(StorageStatusSpecChannel, direct: exchange)

    # rubocop:disable RSpec/ReceiveMessages
    allow(NodeCtld::NodeBunny).to receive(:create_channel).and_return(channel)
    allow(NodeCtld::NodeBunny).to receive(:exchange_name).and_return('node:spec')
    # rubocop:enable RSpec/ReceiveMessages
  end

  it 'keeps whole-zpool root metrics when reading pool datasets' do
    dataset_expander = instance_spy(NodeCtld::DatasetExpander)
    property_reader = instance_double(OsCtl::Lib::Zfs::PropertyReader)
    dataset = NodeCtld::StorageStatus::Dataset.new(
      :filesystem,
      'tank/ct1',
      10,
      20,
      30,
      {
        'available' => NodeCtld::StorageStatus::Property.new(1, 'available', nil),
        'refquota' => NodeCtld::StorageStatus::Property.new(2, 'refquota', nil)
      }
    )
    pool = NodeCtld::StorageStatus::Pool.new(
      'tank',
      'tank',
      'hypervisor',
      true,
      { 'tank/ct1' => dataset },
      nil,
      nil
    )

    allow(OsCtl::Lib::Zfs::PropertyReader).to receive(:new).and_return(property_reader)
    allow(property_reader).to receive(:read)
      .with(['tank'], described_class::READ_PROPERTIES, recursive: true)
      .and_return(tree_with_datasets([
                                       ['tank', { 'used' => '1048576', 'available' => '2097152' }],
                                       ['tank/ct1', { 'available' => '524288', 'refquota' => '3145728' }]
                                     ]))
    allow(dataset_expander).to receive(:check)

    status = described_class.new(dataset_expander)
    status.send(:read, 1 => pool)

    expect(dataset_expander).to have_received(:check) do |seen_pool, root_budgets:|
      expect(seen_pool.used_bytes).to eq(1_048_576)
      expect(seen_pool.available_bytes).to eq(2_097_152)
      expect(root_budgets).to be_empty
    end

    expect(pool.used_bytes).to eq(1_048_576)
    expect(pool.available_bytes).to eq(2_097_152)
    expect(dataset.properties['available'].value).to eq(524_288)
    expect(dataset.properties['refquota'].value).to eq(3_145_728)
  end

  it 'ignores the parent zpool dataset for storage pools under a dataset' do
    dataset_expander = instance_spy(NodeCtld::DatasetExpander)
    property_reader = instance_double(OsCtl::Lib::Zfs::PropertyReader)
    dataset = NodeCtld::StorageStatus::Dataset.new(
      :filesystem,
      'tank/ct/vm1',
      10,
      20,
      30,
      {
        'available' => NodeCtld::StorageStatus::Property.new(1, 'available', nil),
        'refquota' => NodeCtld::StorageStatus::Property.new(2, 'refquota', nil)
      }
    )
    pool = NodeCtld::StorageStatus::Pool.new(
      'tank',
      'tank/ct',
      'primary',
      true,
      { 'tank/ct/vm1' => dataset },
      nil,
      nil
    )

    allow(OsCtl::Lib::Zfs::PropertyReader).to receive(:new).and_return(property_reader)
    allow(property_reader).to receive(:read)
      .with(['tank/ct'], described_class::READ_PROPERTIES, recursive: true)
      .and_return(tree_with_datasets([
                                       ['tank', { 'used' => '2048', 'available' => '4096' }],
                                       ['tank/ct', { 'used' => '1024', 'available' => '3072' }],
                                       ['tank/ct/vm1', { 'available' => '512', 'refquota' => '4096' }]
                                     ]))
    allow(dataset_expander).to receive(:check)

    status = described_class.new(dataset_expander)
    allow(status).to receive(:log)
    status.send(:read, 1 => pool)

    expect(status).not_to have_received(:log).with(:warn, "'tank' not registered in the database")
    expect(pool.used_bytes).to eq(1_024)
    expect(pool.available_bytes).to eq(3_072)
    expect(dataset.properties['available'].value).to eq(512)
    expect(dataset.properties['refquota'].value).to eq(4_096)
  end

  context 'with automatic expansion' do
    let(:expander) { NodeCtld::DatasetExpander.new }
    let(:status) { described_class.new(expander) }
    let(:property_reader) { instance_double(OsCtl::Lib::Zfs::PropertyReader) }

    before do
      $CFG = NodeCtldSpec::FakeCfg.new(
        dataset_expander: {
          enable: true,
          min_avail_bytes: gib / 2,
          min_avail_percent: 1,
          min_pool_avail_bytes: 20 * gib,
          min_pool_avail_percent: 5,
          min_expand_bytes: 20 * gib,
          min_expand_percent: 10
        }
      )
      allow(OsCtl::Lib::Zfs::PropertyReader).to receive(:new).and_return(property_reader)
      command_result = instance_double(OsCtl::Lib::SystemCommandResult, error?: false)
      allow(expander).to receive(:zfs).and_return(command_result)
      allow(expander).to receive(:log)
    end

    it 'waits for the backing root to recover before changing quota and queuing an event' do
      pool = build_pool('tank/ct')
      allow_managed_sample(pool)
      low = tree_with_datasets([['tank', { 'used' => (1984 * gib).to_s, 'available' => (64 * gib).to_s }]])
      recovered = tree_with_datasets([['tank', { 'used' => (1856 * gib).to_s, 'available' => (192 * gib).to_s }]])
      allow(property_reader).to receive(:read).with(['tank'], %w[used available]).and_return(low, low, recovered)

      2.times { status.send(:read, 1 => pool) }

      expect(expander).not_to have_received(:zfs)
      expect(expander).not_to have_received(:log)
      expect(queue).to be_empty
      expect(refquota(pool)).to eq(100 * gib)

      status.send(:read, 1 => pool)

      expect(expander).to have_received(:zfs).with(:set, "refquota=#{120 * gib}", 'tank/ct/vm1', valid_rcs: :all).once
      expect(refquota(pool)).to eq(120 * gib)
      event = have_attributes(original_refquota: 102_400, new_refquota: 122_880, added_space: 20_480)
      expect(queue.to_a).to match([event])
      expect(property_reader).to have_received(:read).with(['tank'], %w[used available]).exactly(3).times
    end

    it 'keeps the tighter managed filesystem reserve when the root has space' do
      pool = build_pool('tank/ct')
      allow_managed_sample(pool, available: 39 * gib)
      allow_root_sample('tank', available: 192 * gib)

      status.send(:read, 1 => pool)

      expect(expander).not_to have_received(:zfs)
      expect(queue).to be_empty
    end

    it 'shares one root measurement and one expansion allowance across siblings' do
      first = build_pool('tank/first')
      second = build_pool('tank/second')
      [first, second].each { |pool| allow_managed_sample(pool) }
      allow_root_sample('tank', available: 40 * gib)

      status.send(:read, 1 => first, 2 => second)

      expect(refquota(first)).to eq(120 * gib)
      expect(refquota(second)).to eq(100 * gib)
      expect(expander).to have_received(:zfs).once
      expect(property_reader).to have_received(:read).with(['tank'], %w[used available]).once
      expect(queue.length).to eq(1)
    end

    [true, false].each do |root_first|
      it "shares headroom when the managed root is read #{root_first ? 'first' : 'last'}" do
        root = build_pool('tank')
        child = build_pool('tank/ct')
        allow_managed_sample(root, available: 40 * gib)
        allow_managed_sample(child)
        allow_root_sample('tank', available: 40 * gib)
        first, second = root_first ? [root, child] : [child, root]

        status.send(:read, 1 => first, 2 => second)

        expect(refquota(first)).to eq(120 * gib)
        expect(refquota(second)).to eq(100 * gib)
        expect(queue.length).to eq(1)
        expect(property_reader).to have_received(:read).with(['tank'], %w[used available])
                                                       .exactly(root_first ? 0 : 1).times
      end
    end

    it 'requires current managed capacity even after a valid prior scan' do
      pool = build_pool('tank')
      allow(property_reader).to receive(:read)
        .with(['tank'], described_class::READ_PROPERTIES, recursive: true)
        .and_return(
          managed_sample(pool, dataset_available: 10 * gib),
          managed_sample(pool, space: {}),
          managed_sample(pool, space: { 'available' => (64 * gib).to_s }),
          managed_sample(pool, space: { 'used' => '100GiB', 'available' => (64 * gib).to_s })
        )

      4.times { status.send(:read, 1 => pool) }

      expect(expander).not_to have_received(:zfs)
      expect(pool.used_bytes).to be_nil
      expect(refquota(pool)).to eq(100 * gib)
      expect(queue).to be_empty
    end

    it 'refuses a root sample with missing or malformed space properties' do
      pool = build_pool('tank/ct')
      allow_managed_sample(pool)
      allow(property_reader).to receive(:read).with(['tank'], %w[used available]).and_return(
        tree_with_datasets([]),
        tree_with_datasets([['tank', { 'available' => (64 * gib).to_s }]]),
        tree_with_datasets([['tank', { 'used' => '-1', 'available' => (64 * gib).to_s }]])
      )

      3.times { status.send(:read, 1 => pool) }

      expect(expander).not_to have_received(:zfs)
      expect(queue).to be_empty
    end

    it 'caches a failed root lookup and continues scanning other roots' do
      first = build_pool('tank/first')
      second = build_pool('tank/second')
      other = build_pool('other/ct')
      [first, second, other].each { |pool| allow_managed_sample(pool) }
      allow(property_reader).to receive(:read)
        .with(['tank'], %w[used available])
        .and_raise(NodeCtld::SystemCommandFailed.new('zfs get', 1, 'read failed'))
      allow_root_sample('other', available: 64 * gib)

      status.send(:read, 1 => first, 2 => second, 3 => other)

      expect(property_reader).to have_received(:read).with(['tank'], %w[used available]).once
      expect(expander).to have_received(:log).with(:warn, 'Failed to get status of pool tank: read failed').once
      expect(expander).to have_received(:zfs).with(:set, "refquota=#{120 * gib}", 'other/ct/vm1', valid_rcs: :all).once
      expect(refquota(first)).to eq(100 * gib)
      expect(refquota(second)).to eq(100 * gib)
      expect(queue.length).to eq(1)
    end

    def build_pool(fs)
      dataset = described_class::Dataset.new(
        :filesystem,
        "#{fs}/vm1",
        10,
        20,
        30,
        {
          'available' => described_class::Property.new(1, 'available', nil),
          'refquota' => described_class::Property.new(2, 'refquota', nil)
        }
      )
      described_class::Pool.new(fs.split('/').first, fs, 'hypervisor', true, { dataset.name => dataset })
    end

    def managed_sample(pool, space: nil, dataset_available: gib / 4)
      space ||= { 'used' => (100 * gib).to_s, 'available' => (64 * gib).to_s }
      tree_with_datasets([
                           [pool.fs, space],
                           [pool.datasets.keys.first, { 'available' => dataset_available.to_s,
                                                        'refquota' => (100 * gib).to_s }]
                         ])
    end

    def allow_managed_sample(pool, available: 64 * gib)
      space = { 'used' => (100 * gib).to_s, 'available' => available.to_s }
      allow(property_reader).to receive(:read)
        .with([pool.fs], described_class::READ_PROPERTIES, recursive: true)
        .and_return(managed_sample(pool, space:))
    end

    def allow_root_sample(name, available:)
      tree = tree_with_datasets([[name, { 'used' => (100 * gib).to_s, 'available' => available.to_s }]])
      allow(property_reader).to receive(:read).with([name], %w[used available]).and_return(tree)
    end

    def refquota(pool)
      pool.datasets.values.first.properties.fetch('refquota').value
    end

    def gib
      1024**3
    end

    def queue
      expander.instance_variable_get(:@submit_queue)
    end
  end

  def tree_with_datasets(datasets)
    OsCtl::Lib::Zfs::DatasetTree.new.tap do |tree|
      datasets.each do |name, properties|
        properties.each { |property, value| tree.add_property(name, property, value) }
      end
    end
  end
end
