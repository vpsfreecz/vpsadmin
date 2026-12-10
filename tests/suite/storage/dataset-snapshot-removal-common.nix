''
  def preview_snapshot_removal(dataset_id, dataset_ids: [dataset_id], **options)
    topology = removal_fixture_topology(dataset_ids)
    _, output = services.vpsadminctl.succeeds(
      args: ['dataset', 'preview_snapshot_removal', dataset_id.to_s],
      parameters: options
    )
    expect(action_state_id(output)).to be_nil
    preview = output
    expect(preview.keys).to match_array(%w[snapshots _meta])
    meta = preview.fetch('_meta')
    expect(meta.keys).to include('manifest_digest', 'plans_to_disable')
    expect(meta.fetch('manifest_digest')).to match(/\Av3:[0-9a-f]{64}\z/)
    expect(meta.fetch('plans_to_disable')).to be_a(Integer).and be >= 0
    datasets = topology.fetch('datasets').to_h { |row| [row.fetch('id'), row] }
    expect(datasets.keys.sort).to eq(dataset_ids.sort)
    snapshots = preview.fetch('snapshots')
    expect(snapshots).to be_a(Array)
    snapshots.each do |row|
      expect(row.keys).to match_array(%w[id dataset_id dataset_name label created_at])
      %w[id dataset_id].each { |key| expect(row.fetch(key)).to be_a(Integer).and be_positive }
      expect(dataset_ids).to include(row.fetch('dataset_id'))
      expect(row.fetch('dataset_name')).to eq(datasets.fetch(row.fetch('dataset_id')).fetch('full_name'))
      expect(row.fetch('label')).to be_a(String).or be_nil
      next if row.fetch('created_at').nil?

      expect(row.fetch('created_at')).to match(/\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\z/)
      expect(Time.iso8601(row.fetch('created_at')).utc.iso8601).to eq(row.fetch('created_at'))
    end
    identities = snapshots.map { |row| [row.fetch('dataset_id'), row.fetch('id')] }
    expected = topology.fetch('copies').flat_map do |copy|
      copy.fetch('snapshots').map { |snapshot| [copy.fetch('dataset_id'), snapshot.fetch('snapshot_id')] }
    end.uniq.sort
    expect(identities).to eq(expected)
    expect(snapshots.map { |row| row.fetch('id') }.uniq.size).to eq(snapshots.size)
    plans_to_disable = options.fetch(:disable_plans, true) ? datasets.values.sum { |row| row.fetch('plan_count') } : 0
    expect(meta.fetch('plans_to_disable')).to eq(plans_to_disable)
    preview
  end

  def remove_reviewed_snapshots(dataset_id, preview, dataset_ids: [dataset_id], **options)
    # Keep an independent pre-queue oracle: queued callbacks can remove DB rows.
    topology = removal_fixture_topology(dataset_ids)
    _, output = services.vpsadminctl.succeeds(
      args: ['dataset', 'remove_snapshots', dataset_id.to_s],
      opts: { block: false },
      parameters: options.merge(manifest_digest: preview.fetch('_meta').fetch('manifest_digest'))
    )
    id = action_state_id(output)
    expect(id).not_to be_nil, output.inspect
    expect_removal_order(id, topology)
    id
  end

  def expect_removal_done(chain_id)
    state = wait_for_chain_states_local(services, chain_id, %i[done failed fatal resolved], timeout: 1200)
    expect(state).to eq(services.class::CHAIN_STATES.fetch(:done)), chain_failure_details(services, chain_id).inspect
    expect(chain_failure_details(services, chain_id)).to be_empty
    wait_for_chain_locks_released(services, chain_id)
  end

  def removal_chain_count
    services.mariadb_scalar(
      sql: "SELECT COUNT(*) FROM transaction_chains WHERE type = 'TransactionChains::Dataset::RemoveSnapshots'"
    )
  end

  def removal_fixture_topology(dataset_ids)
    services.api_ruby_json(code: <<~RUBY)
      ids = #{JSON.dump(dataset_ids)}
      datasets = Dataset.where(id: ids).order(:id).map do |dataset|
        { id: dataset.id, full_name: dataset.full_name,
          plan_count: dataset.primary_dataset_in_pool!.dataset_in_pool_plans.count }
      end
      raise 'missing selected fixture dataset' unless datasets.map { |row| row[:id] } == ids.sort

      copies = DatasetInPool.where(dataset_id: ids).order(:id).map do |copy|
        trees = copy.dataset_trees.order(:id).to_a
        branches = Branch.where(dataset_tree_id: trees.map(&:id)).order(:id).to_a
        { id: copy.id, dataset_id: copy.dataset_id, full_name: copy.dataset.full_name,
          pool_fs: copy.pool.filesystem, source: copy.id == copy.dataset.primary_dataset_in_pool!.id,
          snapshots: copy.snapshot_in_pools.order(:id).map { |sip| { id: sip.id, snapshot_id: sip.snapshot_id } },
          trees: trees.map { |tree| { id: tree.id, name: tree.full_name } },
          branches: branches.map { |branch| { id: branch.id, tree_id: branch.dataset_tree_id, name: branch.full_name } },
          entries: SnapshotInPoolInBranch.where(branch_id: branches.map(&:id)).order(:id).map do |entry|
            { id: entry.id, branch_id: entry.branch_id, snapshot_in_pool_id: entry.snapshot_in_pool_id,
              origin_id: entry.snapshot_in_pool_in_branch_id }
          end }
      end
      puts JSON.dump(datasets: datasets, copies: copies)
    RUBY
  end

  def expect_removal_order(chain_id, topology)
    commands = services.api_ruby_json(code: <<~RUBY)
      handles = { Transactions::Storage::DestroySnapshot.t_type => 'snapshot',
                  Transactions::Storage::DestroyBranch.t_type => 'branch', Transactions::Storage::DestroyTree.t_type => 'tree' }
      rows = Transaction.where(transaction_chain_id: #{Integer(chain_id)}, handle: handles.keys).order(:id).map do |tx|
        { id: tx.id, kind: handles.fetch(tx.handle), input: JSON.parse(tx.input).fetch('input') }
      end
      puts JSON.dump(rows)
    RUBY
    expected = []
    sources = []
    origins = []
    topology.fetch('copies').each do |copy|
      prefix = [copy.fetch('pool_fs'), copy.fetch('full_name')]
      snapshots = copy.fetch('snapshots').to_h { |row| [row.fetch('id'), row] }
      trees = copy.fetch('trees').to_h { |row| [row.fetch('id'), row] }
      branches = copy.fetch('branches').to_h { |row| [row.fetch('id'), row] }
      entries = copy.fetch('entries').to_h { |row| [row.fetch('id'), row] }
      trees.each_value { |tree| expected << ['tree', *prefix, tree.fetch('name'), nil, nil] }
      branch_key = lambda do |id|
        branch = branches.fetch(id)
        ['branch', *prefix, trees.fetch(branch.fetch('tree_id')).fetch('name'), branch.fetch('name'), nil]
      end
      branches.each_key { |id| expected << branch_key.call(id) }
      snapshot_key = lambda do |entry|
        key = branch_key.call(entry.fetch('branch_id'))
        ['snapshot', *key[1..4], snapshots.fetch(entry.fetch('snapshot_in_pool_id')).fetch('snapshot_id')]
      end
      entries.each_value do |entry|
        expected << snapshot_key.call(entry)
        next unless entry.fetch('origin_id')

        origin = entries.fetch(entry.fetch('origin_id'))
        origins << [branch_key.call(entry.fetch('branch_id')), snapshot_key.call(origin)]
      end
      if copy.fetch('source')
        expect(entries).to be_empty
        snapshots.each_value do |snapshot|
          key = ['snapshot', *prefix, nil, nil, snapshot.fetch('snapshot_id')]
          expected << key
          sources << key
        end
      else
        expect(entries.values.map { |row| row.fetch('snapshot_in_pool_id') }.uniq.sort).to eq(snapshots.keys.sort)
      end
    end
    keyed = commands.group_by do |row|
      input = row.fetch('input')
      [row.fetch('kind'), input.fetch('pool_fs'), input.fetch('dataset_name'), input['tree'], input['branch'], input.dig('snapshot', 'id')]
    end
    expect(keyed.keys).to match_array(expected)
    expect(keyed.values.map(&:size)).to all(eq(1))
    source_ids = sources.map { |key| keyed.fetch(key).first.fetch('id') }
    backup_ids = (expected - sources).map { |key| keyed.fetch(key).first.fetch('id') }
    expect(source_ids.min).to be > backup_ids.max if source_ids.any? && backup_ids.any?
    origins.each do |branch, origin|
      expect(keyed.fetch(branch).first.fetch('id')).to be < keyed.fetch(origin).first.fetch('id')
    end
  end

  def source_proof(dataset_id, dip_id, path)
    _, properties = node1.succeeds(
      "zfs get -H -p -o property,value guid,refquota,quota,reservation,refreservation,compression " \
      "#{Shellwords.escape(path)}", timeout: 60
    )
    identity = services.api_ruby_json(code: <<~RUBY)
      d = Dataset.find(#{Integer(dataset_id)})
      puts JSON.dump(id: d.id, user_id: d.user_id, ancestry: d.ancestry,
                     name: d.name, current_history_id: d.current_history_id,
                     object_state: d.object_state)
    RUBY
    {
      'dataset' => identity,
      'copy' => dataset_in_pool_row(services, dip_id),
      'properties' => properties,
      'text' => read_dataset_text(node1, dataset_path: path, relative_path: 'var/tmp/removal-marker'),
      'checksum' => file_checksum(node1, dataset_path: path, relative_path: 'var/tmp/removal-marker')
    }
  end

  def backup_storage_proof(dip_id, path)
    report = backup_topology_report(services, backup_node: node2, dst_dip_id: dip_id, backup_dataset_path: path)
    _, output = node2.succeeds(
      "zfs list -H -r -t filesystem,snapshot -o name #{Shellwords.escape(path)}", timeout: 60
    )
    # Logical child datasets share the path prefix but are a separate scope.
    physical = output.lines.map(&:strip).select { |name| name == path || name.start_with?("#{path}/tree.") }.sort
    expected = [path]
    report.fetch('db').fetch('trees').each { |tree| expected << "#{path}/tree.#{tree.fetch('index')}" }
    report.fetch('db').fetch('branches').each do |branch|
      expected << "#{path}/tree.#{branch.fetch('tree_index')}/branch-#{branch.fetch('name')}.#{branch.fetch('index')}"
    end
    report.fetch('db').fetch('entries').each do |entry|
      expected << "#{path}/tree.#{entry.fetch('tree_index')}/branch-#{entry.fetch('branch_name')}.#{entry.fetch('branch_index')}@#{entry.fetch('snapshot_name')}"
    end
    expect(physical).to eq(expected.sort), report.inspect
    report.merge('physical' => physical, 'snapshots' => snapshot_rows_for_dip(services, dip_id))
  end

  def expect_history_removed(dataset_id, src_dip_id, source_path, backups)
    expect(snapshot_rows_for_dip(services, src_dip_id)).to be_empty
    _, output = node1.succeeds(
      "zfs list -H -r -t snapshot -o name #{Shellwords.escape(source_path)}", timeout: 60
    )
    expect(output.lines.map(&:strip).grep(/^#{Regexp.escape(source_path)}@/)).to be_empty
    backups.each do |dip_id, path|
      report = backup_storage_proof(dip_id, path)
      expect(report.fetch('db').values).to all(be_empty)
      expect(report.fetch('snapshots')).to be_empty
      expect(report.fetch('physical')).to eq([path])
      expect(dataset_in_pool_row(services, dip_id).fetch('dataset_id')).to eq(dataset_id)
    end
    expect(services.mariadb_scalar(sql: "SELECT COUNT(*) FROM snapshots WHERE dataset_id = #{Integer(dataset_id)}")).to eq('0')
  end

  def add_shared_and_empty_history(dip_id, path)
    original = branch_entries_for_dip(services, dip_id).find { |entry| entry.fetch('parent_entry_id').nil? }
    expect(original).not_to be_nil
    original_path = branch_dataset_path('tank/backup-a', @setup.fetch('dataset_full_name'), original)
    rows = services.api_ruby_json(code: <<~RUBY)
      dip = DatasetInPool.find(#{Integer(dip_id)})
      tree = DatasetTree.create!(dataset_in_pool: dip, index: dip.dataset_trees.maximum(:index).to_i + 1,
                                 head: false, confirmed: :confirmed)
      branch = Branch.create!(dataset_tree: tree, name: 'shared', index: 0, head: false, confirmed: :confirmed)
      entry = SnapshotInPoolInBranch.create!(snapshot_in_pool_id: #{Integer(original.fetch('snapshot_in_pool_id'))},
                                             branch: branch, confirmed: :confirmed)
      empty_branch = Branch.create!(dataset_tree: tree, name: 'empty', index: 0, head: false, confirmed: :confirmed)
      empty_tree = DatasetTree.create!(dataset_in_pool: dip, index: tree.index + 1, head: false, confirmed: :confirmed)
      puts JSON.dump(tree: tree.full_name, branch: branch.full_name, empty_branch: empty_branch.full_name,
                     empty_tree: empty_tree.full_name, entry_id: entry.id,
                     tree_id: tree.id, empty_tree_id: empty_tree.id, empty_branch_id: empty_branch.id)
    RUBY
    tree_path = "#{path}/#{rows.fetch('tree')}"
    node2.succeeds("zfs create #{Shellwords.escape(tree_path)}", timeout: 60)
    node2.succeeds(
      "zfs send #{Shellwords.escape("#{original_path}@#{original.fetch('snapshot_name')}")} | " \
      "zfs recv #{Shellwords.escape("#{tree_path}/#{rows.fetch('branch')}")}", timeout: 300
    )
    node2.succeeds("zfs create #{Shellwords.escape("#{tree_path}/#{rows.fetch('empty_branch')}")}", timeout: 60)
    node2.succeeds("zfs create #{Shellwords.escape("#{path}/#{rows.fetch('empty_tree')}")}", timeout: 60)
    rows
  end

  def cached_plan_jobs(dip_id)
    services.api_ruby_json(code: <<~RUBY)
      source = DatasetInPool.find(#{Integer(dip_id)})
      jobs = source.src_dataset_actions.map { |a| { id: a.id, kind: a.action, destination: a.dst_dataset_in_pool_id } }
      source.group_snapshots.each do |member|
        jobs << { id: member.dataset_action_id, kind: 'group_snapshot', members: [source.id] }
      end
      puts JSON.dump(jobs)
    RUBY
  end

  def run_cached_jobs(jobs, source_id)
    services.api_ruby_json(code: <<~RUBY)
      #{api_session_prelude(admin_user_id)}
      jobs = JSON.parse(#{JSON.dump(jobs).inspect})
      chains = jobs.map do |job|
        chain, = if job.fetch('kind') == 'group_snapshot'
          TransactionChains::Dataset::GroupSnapshot.fire(
            DatasetInPool.where(id: job.fetch('members')).to_a, expected_action: job.fetch('id')
          )
        else
          TransactionChains::Dataset::Backup.fire(
            DatasetInPool.find(#{Integer(source_id)}), DatasetInPool.find(job.fetch('destination')),
            expected_action: job.fetch('id')
          )
        end
        chain&.id
      end
      puts JSON.dump(chains)
    RUBY
  end
''
