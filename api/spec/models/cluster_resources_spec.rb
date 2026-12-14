# frozen_string_literal: true

require 'spec_helper'

RSpec.describe VpsAdmin::API::ClusterResources do
  around { |example| with_current_context(user: SpecSeed.user) { example.run } }

  %i[cpu memory swap diskspace ipv4 ipv4_private ipv6].each do |name|
    context "with #{name}" do
      let(:resource) { ClusterResource.find_by!(name:) }
      let(:fixture) { create_netif_vps_fixture! }
      let(:owner) do
        if name.to_s.start_with?('ipv')
          SpecSeed.user.environment_user_configs.find_by!(environment: SpecSeed.environment)
        elsif name == :diskspace
          fixture[:dataset_in_pool]
        else
          fixture[:vps]
        end
      end
      let(:budget) do
        UserClusterResource.find_or_initialize_by(
          user: SpecSeed.user, environment: SpecSeed.environment, cluster_resource: resource
        ).tap { |r| r.update!(value: 100) }
      end
      let(:use) do
        budget
        owner.allocate_resource!(name, 20, user: SpecSeed.user, confirmed: ClusterResourceUse.confirmed(:confirmed))
      end

      before { resource.update!(min: 0, max: 100, stepsize: 2) }

      it 'preserves absolute update persistence and return values', :absolute do
        original = use
        proposed = owner.reallocate_resource!(name, 24, user: SpecSeed.user)
        expect(proposed).to be_a(ClusterResourceUse)
        expect(proposed.value).to eq(24)
        expect(original.reload.value).to eq(20)
        expect(owner.reallocate_resource!(name, 26, user: SpecSeed.user, save: true)).to be(true)
        expect(original.reload.value).to eq(26)
      end

      it 'preserves first-use creation and confirmation state', :absolute do
        budget
        row = owner.reallocate_resource!(name, 20, user: SpecSeed.user)
        expect(row).to be_persisted
        expect(row.confirmed).to eq(:confirm_create)
        expect(owner.get_cluster_resources([name]).pluck(:id)).to eq([row.id])
      end

      it 'preserves limits, overrides and step validation', :absolute do
        original = use
        expect { owner.reallocate_resource!(name, 102, user: SpecSeed.user) }
          .to raise_error(VpsAdmin::API::Exceptions::ClusterResourceAllocationError)
        expect(owner.reallocate_resource!(name, 102, user: SpecSeed.user, override: true).value).to eq(102)
        expect { owner.reallocate_resource!(name, 23, user: SpecSeed.user, override: true) }
          .to raise_error(VpsAdmin::API::Exceptions::ClusterResourceAllocationError)
        expect(original.reload.value).to eq(20)
      end

      it 'preserves administrative limits until explicitly overridden', :absolute do
        original = use
        with_current_context(user: SpecSeed.admin) do
          owner.reallocate_resource!(name, 20, user: SpecSeed.user, save: true, lock_type: :not_more)
        end
        expect { owner.reallocate_resource!(name, 22, user: SpecSeed.user) }
          .to raise_error(VpsAdmin::API::Exceptions::ClusterResourceAllocationError)
        expect(original.reload.admin_lock_type).to eq('not_more')
        expect(original.admin_limit).to eq(20)
        with_current_context(user: SpecSeed.admin) do
          owner.reallocate_resource!(name, 22, user: SpecSeed.user, save: true, lock_type: :no_lock)
        end
        expect(original.reload.admin_limit).to be_nil
      end

      it 'applies positive, negative and zero relative changes without leaking locks' do
        original = use
        [4, -2, 0].each do |delta|
          changed = owner.adjust_resource!(name, delta:, user: SpecSeed.user, save: true)
          expect(changed).to be_a(ClusterResourceUse)
        end
        expect(original.reload.value).to eq(22)
        expect(budget).not_to be_locked
      end

      it 'uses the shared validation for relative changes and leaves failures atomic' do
        original = use
        [82, -22, 1].each do |delta|
          expect { owner.adjust_resource!(name, delta:, user: SpecSeed.user, save: true) }
            .to raise_error(ActiveRecord::RecordInvalid)
          expect(original.reload.value).to eq(20)
          expect(budget).not_to be_locked
        end
        expect(owner.adjust_resource!(name, delta: 82, user: SpecSeed.user, save: true, override: true).value).to eq(102)
      end

      it 'retains deferred usage and quota reservation until confirmation' do
        original = use
        chain = build_transaction_chain!
        proposed = owner.adjust_resource!(name, delta: 4, user: SpecSeed.user, chain:)
        expect(proposed.value).to eq(24)
        expect(original.reload.value).to eq(20)
        expect(budget.get_current_lock.locked_by).to eq(chain)
        expect { owner.adjust_resource!(name, delta: 2, user: SpecSeed.user, save: true) }
          .to raise_error(ResourceLocked)
      end

      it 'creates a missing deferred use through the existing allocation path' do
        budget
        chain = build_transaction_chain!
        row = owner.adjust_resource!(name, delta: 20, user: SpecSeed.user, chain:)
        expect(row).to be_persisted
        expect(row.value).to eq(20)
        expect(row.confirmed).to eq(:confirm_create)
        expect(budget.get_current_lock.locked_by).to eq(chain)
      end

      it 'rejects a relative proposal with no persistence or chain' do
        expect { owner.adjust_resource!(name, delta: 2, user: SpecSeed.user) }
          .to raise_error(ArgumentError, /save: true or a chain/)
      end

      it 'preserves missing user resource errors' do
        owner
        budget.destroy!
        expect { owner.reallocate_resource!(name, 20, user: SpecSeed.user) }
          .to raise_error(VpsAdmin::API::Exceptions::UserResourceMissing)
        expect { owner.adjust_resource!(name, delta: 20, user: SpecSeed.user, save: true) }
          .to raise_error(VpsAdmin::API::Exceptions::UserResourceMissing)
      end

      it 'preserves generic resource free and transfer behavior', :absolute do
        original = use
        target = UserClusterResource.find_or_initialize_by(
          user: SpecSeed.other_user, environment: SpecSeed.environment, cluster_resource: resource
        )
        target.update!(value: 100)
        changes = owner.transfer_resources!(SpecSeed.other_user)
        expect(changes.values).to include(user_cluster_resource_id: target.id)
        expect(original.reload.user_cluster_resource_id).to eq(budget.id)
        owner.free_resource!(name, free_object: false)
        expect(original.reload.confirmed).to eq(:confirm_destroy)
      end
    end
  end

  %i[en cs].each do |locale|
    context "with allocation errors in #{locale}" do
      around { |example| ::I18n.with_locale(locale) { example.run } }

      def resource_budget(name, value)
        resource = ClusterResource.find_by!(name:)
        UserClusterResource.find_or_initialize_by(
          user: SpecSeed.user, environment: SpecSeed.environment, cluster_resource: resource
        ).tap { |budget| budget.update!(value:) }
      end

      def allocate_entire_budget(owner, name, value)
        resource_budget(name, value)
        owner.allocate_resource!(name, value, user: SpecSeed.user, confirmed: ClusterResourceUse.confirmed(:confirmed))
      end

      it 'localizes combined bounds, step size and administrative locks in validation order' do
        budget = resource_budget(:memory, 10)
        budget.cluster_resource.update!(min: 2, max: 4, stepsize: 2)
        use = ClusterResourceUse.new(
          user_cluster_resource: budget, class_name: 'Vps', value: 5, admin_lock_type: :absolute, admin_limit: 4
        )
        expected = {
          en: [
            [
              'one VPS cannot use more than 4 MB of Memory resource',
              'Memory is not a multiple of step size (2 MB)',
              'you must use exactly 4 MB of Memory'
            ],
            ['one VPS cannot use less than 2 MB of Memory resource', 'you must use at least 2 MB of Memory'],
            ['you can use at most 2 MB of Memory']
          ],
          cs: [
            [
              'Pro jeden objekt typu VPS je maximum 4 MB (Paměť).',
              'Hodnota zdroje Paměť musí být násobkem 2 MB.',
              'Musíš využít přesně 4 MB (Paměť).'
            ],
            ['Pro jeden objekt typu VPS je minimum 2 MB (Paměť).', 'Musíš využít alespoň 2 MB (Paměť).'],
            ['Můžeš využít nejvýše 2 MB (Paměť).']
          ]
        }.fetch(locale)

        expect(use).not_to be_valid
        expect(use.errors[:value]).to eq(expected[0])

        use.assign_attributes(value: 0, admin_lock_type: :not_less, admin_limit: 2)
        expect(use).not_to be_valid
        expect(use.errors[:value]).to eq(expected[1])
        use.value = 2
        expect(use).to be_valid

        use.assign_attributes(value: 4, admin_lock_type: :not_more)
        expect(use).not_to be_valid
        expect(use.errors[:value]).to eq(expected[2])
        use.value = 2
        expect(use).to be_valid
      end

      it 'formats storage units and identifies the existing dataset by path or ID' do
        dataset, dip = create_dataset_with_pool!(user: SpecSeed.user, pool: SpecSeed.pool, name: 'allocation-spec')
        use = allocate_entire_budget(dip, :diskspace, 1536)
        use.value = 2048
        message = {
          en: 'you only have 0 Bytes of Disk space in Spec Env left. %{owner} can use at most 1.5 GB of Disk space. ' \
              'Either reconfigure the dataset or contact support if you need more resources.',
          cs: 'V prostředí Spec Env ti zbývá 0 B (Diskový prostor). %{owner} může využít nejvýše 1.5 GB (Diskový prostor). ' \
              'Uprav nastavení datasetu nebo se obrať na podporu, pokud potřebuješ víc zdrojů.'
        }.fetch(locale)

        expect(use).not_to be_valid
        expect(use.errors[:value]).to eq([format(message, owner: "Dataset #{dataset.full_name}")])

        use.row_id = 0
        expect(use).not_to be_valid
        expect(use.errors[:value]).to eq([format(message, owner: 'Dataset 0')])
      end

      it 'keeps user identifiers and custom IP labels, with support advice only' do
        config = SpecSeed.user.environment_user_configs.find_by!(environment: SpecSeed.environment)
        use = allocate_entire_budget(config, :ipv4_private, 1)
        resource = use.user_cluster_resource.cluster_resource
        resource.update!(label: 'Private IPv4 address')
        use.value = 2
        message, owner, default_label = {
          en: [
            'you only have 0 of %{label} in Spec Env left. %{owner} can use at most 1 of %{label}. ' \
            'Contact support if you need more resources.',
            'User', 'Private IPv4 address'
          ],
          cs: [
            'V prostředí Spec Env ti zbývá 0 (%{label}). %{owner} může využít nejvýše 1 (%{label}). ' \
            'Pokud potřebuješ víc zdrojů, obrať se na podporu.',
            'Uživatel', 'Privátní IPv4'
          ]
        }.fetch(locale)

        expect(use).not_to be_valid
        expect(use.errors[:value]).to eq(
          [format(message, owner: "#{owner} #{config.user_id} #{config.user.login}", label: default_label)]
        )

        resource.update!(label: 'Lab IPv4')
        use.row_id = 0
        expect(use).not_to be_valid
        expect(use.errors[:value]).to eq([format(message, owner:, label: 'Lab IPv4')])

        use.class_name = 'CustomOwner'
        expect(use).not_to be_valid
        expect(use.errors[:value]).to eq([format(message, owner: 'CustomOwner', label: 'Lab IPv4')])
      end
    end
  end

  it 'keeps unrelated pending owner attributes in both update modes' do
    fixture = create_netif_vps_fixture!
    vps = fixture[:vps]
    ensure_numeric_resources!(user: SpecSeed.user, environment: SpecSeed.environment)
    use = vps.allocate_resource!(:cpu, 2, user: SpecSeed.user, confirmed: ClusterResourceUse.confirmed(:confirmed))
    vps.info = 'pending change'
    vps.reallocate_resource!(:cpu, 3, user: SpecSeed.user)
    expect(vps.info).to eq('pending change')
    vps.adjust_resource!(:cpu, delta: 1, user: SpecSeed.user, save: true)
    expect(vps.info).to eq('pending change')
    expect(vps).to be_info_changed
    expect(use.reload.value).to eq(3)
  end
end
