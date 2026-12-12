require 'spec_helper'

RSpec.describe 'Dataset snapshot removal' do # rubocop:disable RSpec/DescribeClass
  let(:fixture) do
    create_dataset_pair!(user: SpecSeed.user, pool: create_pool!(node: SpecSeed.node, role: :primary),
                         backup_pool: create_pool!(node: SpecSeed.other_node, role: :backup))
  end
  let(:dataset) { fixture[0] }
  let(:source) { fixture[1] }
  let(:target) { fixture[2] }

  let(:target_node_active) { target.pool.node.active }

  def submit(action, payload = {})
    post vpath("/datasets/#{dataset.id}/#{action}"), JSON.generate(dataset: payload), 'CONTENT_TYPE' => 'application/json'
  end

  def digest
    VpsAdmin::API::Operations::Dataset::RemoveSnapshots.new.prepare(dataset, chain: nil, recursive: false, disable_plans: true)
                                                       .inventory.fetch(:manifest_digest)
  end

  def created_environment_plans
    @created_environment_plans ||= []
  end

  # These committed fixtures must not reuse or delete a shared environment plan.
  def create_environment_plan!
    EnvironmentDatasetPlan.create!(
      environment: source.pool.node.location.environment,
      dataset_plan: DatasetPlan.find_by!(name: 'daily_backup'),
      user_add: true,
      user_remove: true
    ).tap { |plan| created_environment_plans << plan }
  end

  before do
    header 'Accept', 'application/json'
    target
    target_node_active
  end

  after do |example|
    next unless example.metadata[:no_transaction]

    target.pool.node.update!(active: target_node_active)
    DatasetAction.where(src_dataset_in_pool: [source, target]).or(DatasetAction.where(dst_dataset_in_pool: [source, target])).delete_all
    DatasetInPoolPlan.where(dataset_in_pool: [source, target]).delete_all
    EnvironmentDatasetPlan.where(id: created_environment_plans.map(&:id)).delete_all
    SnapshotInPoolInBranch.joins(:snapshot_in_pool).where(snapshot_in_pools: { dataset_in_pool_id: target.id }).delete_all
    SnapshotInPool.where(dataset_in_pool: [source, target]).delete_all
    Snapshot.where(dataset: dataset).delete_all
    Branch.where(dataset_tree: target.dataset_trees).delete_all
    DatasetTree.where(dataset_in_pool: target).delete_all
    ids = DatasetProperty.where(dataset_in_pool: [source, target]).pluck(:id)
    DatasetPropertyHistory.where(dataset_property_id: ids).delete_all
    DatasetProperty.where(id: ids).delete_all
    DatasetInPool.where(id: [source.id, target.id]).delete_all
    Dataset.where(id: dataset.id).delete_all
    DatasetProperty.where(pool_id: [source.pool_id, target.pool_id]).delete_all
    Pool.where(id: [source.pool_id, target.pool_id]).delete_all
  end

  it 'serializes typed complete rows with global digest and plan effects without a task receipt', :no_transaction do
    snapshot, = create_snapshot!(dataset:, dip: source, name: 'reviewed-snapshot', label: '<review & retain>')
    tree = create_tree!(dip: target)
    branch = create_branch!(tree:, name: 'history')
    attach_snapshot_to_branch!(sip: mirror_snapshot!(snapshot:, dip: target), branch:)
    as(SpecSeed.admin) { submit('preview_snapshot_removal') }
    expect(json['status']).to be(true), last_response.body
    expect(json.fetch('response').keys).to match_array(%w[snapshots _meta])
    expect(json.dig('response', 'snapshots')).to eq([
                                                      { 'id' => snapshot.id, 'dataset_id' => dataset.id, 'dataset_name' => dataset.full_name,
                                                        'label' => '<review & retain>', 'created_at' => snapshot.created_at.utc.iso8601 }
                                                    ])
    meta = json.dig('response', '_meta')
    expect(meta.keys).to match_array(%w[manifest_digest plans_to_disable])
    expect(meta.fetch('manifest_digest')).to match(/\Av3:[0-9a-f]{64}\z/)
    expect(meta.fetch('plans_to_disable')).to eq(0)
    if ENV['SNAPSHOT_REMOVAL_FIXTURES']
      File.write(File.join(ENV.fetch('SNAPSHOT_REMOVAL_FIXTURES'), 'preview.json'), JSON.pretty_generate(json))
      File.write(File.join(ENV.fetch('SNAPSHOT_REMOVAL_FIXTURES'), 'preview.request.json'), JSON.pretty_generate(dataset_id: dataset.id, options: { recursive: false, disable_plans: true }))
    end
  end

  %w[preview_snapshot_removal remove_snapshots].each do |action|
    it "denies unauthenticated #{action}" do
      submit(action)
      expect(last_response.status).to eq(401)
    end

    %i[user other_user].each do |role|
      it "denies #{role} #{action}" do
        as(SpecSeed.public_send(role)) { submit(action) }
        expect(last_response.status).to eq(403)
      end
    end

    it "denies support #{action} independently of ownership" do
      support = SpecSeed.user
      support.update!(level: 21)
      as(support) { submit(action) }
      expect(last_response.status).to eq(403)
    end
  end

  it 'returns the normal empty dataset and task receipt for empty history' do
    as(SpecSeed.admin) { submit('remove_snapshots', manifest_digest: digest) }
    expect(json['status']).to be(true), last_response.body
    expect(json.dig('response', 'dataset')).to eq({})
    expect(json.dig('response', '_meta', 'action_state_id')).to be_a(Integer)
  end

  it 'advertises the typed list and global scalar metadata through ordinary action descriptions' do
    as(SpecSeed.admin) { options "#{vpath("/datasets/#{dataset.id}/preview_snapshot_removal")}?method=POST" }
    expect(json.dig('response', 'blocking')).to be(false)
    expect(json.dig('response', 'output', 'layout')).to eq('hash_list')
    expect(json.dig('response', 'output', 'namespace')).to eq('snapshots')
    params = json.dig('response', 'output', 'parameters')
    expect(params.keys).to match_array(%w[id dataset_id dataset_name created_at label])
    expect(params.transform_values { |value| value.fetch('type') }).to eq(
      'id' => 'Integer', 'dataset_id' => 'Integer', 'dataset_name' => 'String', 'created_at' => 'Datetime', 'label' => 'String'
    )
    expect(params.transform_values { |value| value.fetch('label') }).to eq(
      'id' => 'Snapshot ID', 'dataset_id' => 'Dataset ID', 'dataset_name' => 'Dataset name', 'created_at' => 'Created at', 'label' => 'Label'
    )
    expect(params.fetch('created_at').fetch('nullable')).to be(true)
    expect(params.fetch('label').fetch('nullable')).to be(true)
    metadata = json.dig('response', 'meta', 'global', 'output', 'parameters')
    expect(metadata.keys).to match_array(%w[manifest_digest plans_to_disable])
    expect(metadata.transform_values { |value| value.fetch('type') }).to eq('manifest_digest' => 'String', 'plans_to_disable' => 'Integer')
    preview_description = json
    as(SpecSeed.admin) { options "#{vpath("/datasets/#{dataset.id}/remove_snapshots")}?method=POST" }
    expect(json.dig('response', 'input', 'parameters', 'manifest_digest', 'required')).to be(true), last_response.body
    if ENV['SNAPSHOT_REMOVAL_FIXTURES']
      File.write(File.join(ENV.fetch('SNAPSHOT_REMOVAL_FIXTURES'), 'description.json'), JSON.pretty_generate(preview_description))
    end
  end

  it 'keeps global metadata on an empty list with nonzero plan effects', :no_transaction do
    environment = source.pool.node.location.environment
    existing_plan = EnvironmentDatasetPlan.joins(:dataset_plan).find_by(
      environment: environment, dataset_plans: { name: 'daily_backup' }
    )
    original_flags = existing_plan&.slice(:user_add, :user_remove)
    _, plan = create_daily_backup_env_plan!(environment: environment)
    assignment = source.add_plan(plan)
    as(SpecSeed.admin) { submit('preview_snapshot_removal') }
    expect(json['status']).to be(true), last_response.body
    expect(json.dig('response', 'snapshots')).to eq([])
    expect(json.dig('response', '_meta', 'manifest_digest')).to match(/\Av3:[0-9a-f]{64}\z/)
    expect(json.dig('response', '_meta', 'plans_to_disable')).to eq(1)
    if ENV['SNAPSHOT_REMOVAL_FIXTURES']
      File.write(File.join(ENV.fetch('SNAPSHOT_REMOVAL_FIXTURES'), 'empty-plans.json'), JSON.pretty_generate(json))
      File.write(File.join(ENV.fetch('SNAPSHOT_REMOVAL_FIXTURES'), 'empty-plans.request.json'), JSON.pretty_generate(dataset_id: dataset.id, options: { recursive: false, disable_plans: true }))
    end
    as(SpecSeed.admin) { submit('preview_snapshot_removal', disable_plans: false) }
    expect(json.dig('response', 'snapshots')).to eq([])
    expect(json.dig('response', '_meta', 'plans_to_disable')).to eq(0)
  ensure
    source.del_plan(assignment) if assignment
    if existing_plan
      existing_plan.reload.update!(original_flags)
    else
      plan&.destroy!
    end
  end

  it 'serializes null dates and labels for snapshots that exist only in old backup history', :no_transaction do
    snapshot, sip = create_snapshot!(dataset:, dip: target, name: 'backup-only', label: nil)
    snapshot.update!(created_at: nil, history_id: dataset.current_history_id + 1)
    attach_snapshot_to_branch!(sip:, branch: create_branch!(tree: create_tree!(dip: target, head: false), name: 'old', head: false))
    target.pool.update!(is_open: false)
    as(SpecSeed.admin) { submit('preview_snapshot_removal') }
    expect(json['status']).to be(true), last_response.body
    expect(json.dig('response', 'snapshots')).to eq([
                                                      { 'id' => snapshot.id, 'dataset_id' => dataset.id, 'dataset_name' => dataset.full_name,
                                                        'created_at' => nil, 'label' => nil }
                                                    ])
    if ENV['SNAPSHOT_REMOVAL_FIXTURES']
      File.write(File.join(ENV.fetch('SNAPSHOT_REMOVAL_FIXTURES'), 'backup-only-null.json'), JSON.pretty_generate(json))
    end
  ensure
    target.pool.update!(is_open: true)
  end

  it 'requires a reviewed digest' do
    as(SpecSeed.admin) { submit('remove_snapshots') }
    expect(json['status']).to be(false)
    expect(json.fetch('errors')).to have_key('manifest_digest')
  end

  %w[v1 v2 v3 malformed].each do |version|
    it "returns a stable top-level stale marker for #{version} with no queued task" do
      before = TransactionChain.count
      as(SpecSeed.admin) { submit('remove_snapshots', manifest_digest: "#{version}:#{'0' * 64}") }
      expect(json['status']).to be(false)
      expect(json.fetch('errors')).to eq('manifest_digest' => ['stale_preview'])
      expect(json['message']).to be_a(String)
      expect(TransactionChain.count).to eq(before)
      if ENV['SNAPSHOT_REMOVAL_FIXTURES']
        File.write(File.join(ENV.fetch('SNAPSHOT_REMOVAL_FIXTURES'), 'stale.json'), JSON.pretty_generate(json))
      end
    end
  end

  %w[preview_snapshot_removal remove_snapshots].each do |action|
    it "redacts a missing internal plan model for #{action}", :no_transaction do
      reviewed = digest
      plan = create_environment_plan!
      membership = DatasetInPoolPlan.create!(dataset_in_pool: source, environment_dataset_plan: plan)
      plan.delete
      before = [TransactionChain.count, Transaction.count, ResourceLock.count]
      expect { as(SpecSeed.admin) { submit(action, manifest_digest: reviewed) } }.to output(/ActiveRecord::RecordNotFound:/).to_stderr
      expect(last_response.status).to eq(404)
      expect(json['message']).to eq(VpsAdmin::API::I18n.t('errors.snapshot_removal_rejected'))
      expect(json['response']).to be_nil
      expect([TransactionChain.count, Transaction.count, ResourceLock.count]).to eq(before)
    ensure
      membership&.delete
    end

    %i[pending_copy unavailable_pool unavailable_node inactive_dataset unsupported_automation].each do |reason|
      it "redacts #{reason} preparation details for #{action} without queuing work", no_transaction: action == 'preview_snapshot_removal' do
        reviewed = digest
        case reason
        when :pending_copy then target.update!(confirmed: DatasetInPool.confirmed(:confirm_create))
        when :unavailable_pool then target.pool.update!(state: :faulted)
        when :unavailable_node then target.pool.node.update!(active: false)
        when :inactive_dataset then dataset.update!(object_state: :deleted)
        when :unsupported_automation then DatasetAction.create!(action: :snapshot, src_dataset_in_pool: source)
        end
        before = [TransactionChain.count, Transaction.count, ResourceLock.count]
        expect { as(SpecSeed.admin) { submit(action, manifest_digest: reviewed) } }.to output(/Snapshot removal.*rejected:/).to_stderr
        expect(json['status']).to be(false)
        expect(json['message']).to eq(VpsAdmin::API::I18n.t('errors.snapshot_removal_rejected'))
        expect(json['message']).not_to match(/\d|pool|node|tree|branch|copy|Dataset|SnapshotInPool/)
        expect(json['response']).to be_nil
        expect([TransactionChain.count, Transaction.count, ResourceLock.count]).to eq(before)
        if ENV['SNAPSHOT_REMOVAL_FIXTURES']
          File.write(File.join(ENV.fetch('SNAPSHOT_REMOVAL_FIXTURES'), 'rejection.json'), JSON.pretty_generate(json))
        end
      end
    end
  end

  it 'redacts an actual conflicting resource lock before the global lock handler can expose its label' do
    reviewed = digest
    lock = source.acquire_lock
    before = [TransactionChain.count, Transaction.count, ResourceLock.count]
    expect { as(SpecSeed.admin) { submit('remove_snapshots', manifest_digest: reviewed) } }.to output(/ResourceLocked:/).to_stderr
    expect(json['status']).to be(false)
    expect(last_response.status).to eq(423)
    expect(json['message']).to eq(VpsAdmin::API::I18n.t('errors.resource_locked'))
    expect(json['response']).to be_nil
    expect([TransactionChain.count, Transaction.count, ResourceLock.count]).to eq(before)
    expect(lock.reload).to be_persisted
  end
end
