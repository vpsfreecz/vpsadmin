# frozen_string_literal: true

require 'securerandom'

RSpec.describe 'VpsAdmin::API::Resources::VPS write actions' do # rubocop:disable RSpec/DescribeClass
  include CoreResourceSpecHelpers

  before do
    header 'Accept', 'application/json'
    SpecSeed.location
    SpecSeed.other_location
    SpecSeed.environment
    SpecSeed.other_environment
    SpecSeed.node
    SpecSeed.other_node
    SpecSeed.pool
    SpecSeed.other_pool
    SpecSeed.os_family
    SpecSeed.os_template
    SpecSeed.dns_resolver
    SpecSeed.other_dns_resolver
  end

  def index_path
    vpath('/vpses')
  end

  def show_path(id)
    vpath("/vpses/#{id}")
  end

  def set_maintenance_path(id)
    vpath("/vpses/#{id}/set_maintenance")
  end

  def start_path(id)
    vpath("/vpses/#{id}/start")
  end

  def stop_path(id)
    vpath("/vpses/#{id}/stop")
  end

  def restart_path(id)
    vpath("/vpses/#{id}/restart")
  end

  def passwd_path(id)
    vpath("/vpses/#{id}/passwd")
  end

  def boot_path(id)
    vpath("/vpses/#{id}/boot")
  end

  def reinstall_path(id)
    vpath("/vpses/#{id}/reinstall")
  end

  def migrate_path(id)
    vpath("/vpses/#{id}/migrate")
  end

  def clone_path(id)
    vpath("/vpses/#{id}/clone")
  end

  def swap_with_path(id)
    vpath("/vpses/#{id}/swap_with")
  end

  def replace_path(id)
    vpath("/vpses/#{id}/replace")
  end

  def deploy_public_key_path(id)
    vpath("/vpses/#{id}/deploy_public_key")
  end

  def json_get(path, params = nil)
    get path, params, {
      'CONTENT_TYPE' => 'application/json',
      'rack.input' => StringIO.new('{}')
    }
  end

  def json_post(path, payload)
    post path, JSON.dump(payload), {
      'CONTENT_TYPE' => 'application/json'
    }
  end

  def json_put(path, payload)
    put path, JSON.dump(payload), {
      'CONTENT_TYPE' => 'application/json'
    }
  end

  def json_delete(path, payload = nil)
    if payload
      delete path, JSON.dump(payload), {
        'CONTENT_TYPE' => 'application/json'
      }
    else
      delete path, {}, {
        'CONTENT_TYPE' => 'application/json',
        'rack.input' => StringIO.new('{}')
      }
    end
  end

  def vps_obj
    json.dig('response', 'vps') || json['response']
  end

  def response_errors
    json.dig('response', 'errors') || json['errors'] || {}
  end

  def response_message
    json['message'] || json.dig('response', 'message')
  end

  def resource_id(value)
    return value['id'] if value.is_a?(Hash)

    value
  end

  def expect_status(code)
    path = last_request&.path
    message = "Expected status #{code} for #{path}, got #{last_response.status} body=#{last_response.body}"
    expect(last_response.status).to eq(code), message
  end

  def random_ipv4
    "192.0.2.#{200 + SecureRandom.random_number(40)}"
  end

  def fake_chain!(klass)
    TransactionChain.create!(
      name: klass.chain_name,
      type: klass.name,
      state: :queued,
      size: 1,
      user: User.current,
      user_session: UserSession.current
    )
  end

  shared_examples 'an action at the VPS count limit' do
    before do
      set_env_config!(
        user: SpecSeed.user,
        environment: SpecSeed.environment,
        attrs: { can_create_vps: true, max_vps_count: 1 }
      )
    end

    after { header 'Accept-Language', nil }

    {
      'cs' => 'V tomto prostředí už máš maximální počet VPS.',
      'en' => 'cannot create more VPSes in this environment'
    }.each do |language, expected_message|
      it "localizes the VPS count limit for Accept-Language #{language}" do
        header 'Accept-Language', language

        expect do
          as(SpecSeed.user) { request_at_count_limit }
        end.not_to(change { [Vps.count, TransactionChain.count] })

        expect_status(200)
        expect(json['status']).to be(false)
        expect(response_message).to eq(expected_message)
      end
    end
  end

  describe 'API description' do
    it 'includes vps write endpoints' do
      scopes = EndpointInventory.scopes_for_version(self, api_version)
      expect(scopes).to include(
        'vps#create',
        'vps#update',
        'vps#delete',
        'vps#set_maintenance',
        'vps#start',
        'vps#stop',
        'vps#restart',
        'vps#passwd',
        'vps#boot',
        'vps#reinstall',
        'vps#migrate',
        'vps#clone',
        'vps#swap_with',
        'vps#replace',
        'vps#deploy_public_key'
      )
    end
  end

  describe 'Create' do
    let(:hostname) { "spec-create-#{SecureRandom.hex(4)}" }
    let(:payload) do
      {
        user: SpecSeed.other_user.id,
        node: SpecSeed.node.id,
        hostname: hostname,
        os_template: SpecSeed.os_template.id,
        dns_resolver: SpecSeed.dns_resolver.id,
        cpu: 2,
        memory: 1024,
        swap: 512,
        diskspace: 10_000
      }
    end

    before do
      allow(TransactionChains::Vps::Create).to receive(:fire) do |vps, _opts|
        vps.dataset_in_pool ||= create_dataset_in_pool!(pool: pool_for_node(vps.node), user: vps.user)
        vps.confirmed = :confirmed
        vps.save!
        [fake_chain!(TransactionChains::Vps::Create), vps]
      end
    end

    it 'rejects unauthenticated access' do
      json_post index_path, vps: payload

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'allows admin to create VPS for another user' do
      expect do
        as(SpecSeed.admin) { json_post index_path, vps: payload }
      end.to change(TransactionChain, :count).by(1)

      expect_status(200)
      expect(json['status']).to be(true)

      record = Vps.find_by!(hostname: hostname)
      expect(record.user_id).to eq(SpecSeed.other_user.id)
      expect(record.node_id).to eq(SpecSeed.node.id)
    end

    it 'returns validation errors for missing hostname' do
      as(SpecSeed.admin) { json_post index_path, vps: payload.except(:hostname) }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_errors.keys.map(&:to_s)).to include('hostname')
    end

    it 'rejects user namespace map belonging to a different user' do
      user_ns = UserNamespace.create!(
        user: SpecSeed.user,
        block_count: 0,
        offset: 100_000,
        size: 1_000
      )
      user_map = UserNamespaceMap.create_direct!(user_ns, 'Spec map')

      as(SpecSeed.admin) do
        json_post index_path, vps: payload.merge(user_namespace_map: user_map.id)
      end

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('user namespace map has to belong to VPS owner')
    end

    context 'with real storage placement' do
      let(:storage_payload) do
        payload.merge(user: SpecSeed.user.id, diskspace: 320 * 1024, ipv4: 0, ipv6: 0, start: false)
      end
      let(:location_payload) do
        storage_payload.except(:user, :node).merge(location: SpecSeed.location.id)
      end
      let(:storage_messages) do
        {
          admin: {
            'en' => 'The requested disk space for this VPS could not be allocated on the selected node. ' \
                    'Try another node or request less disk space. If neither is an option, contact support.',
            'cs' => 'Na vybraném nodu se nepodařilo přidělit požadované místo na disku pro VPS. ' \
                    'Zkus vybrat jiný node nebo zadat menší velikost disku. ' \
                    'Pokud ani jedna možnost nepřipadá v úvahu, obrať se na podporu.'
          },
          member: {
            'en' => 'The requested disk space for this VPS could not be allocated. ' \
                    'Try requesting less disk space or choosing another available location. ' \
                    'If neither is an option, contact support.',
            'cs' => 'Pro VPS se nepodařilo přidělit požadované místo na disku. ' \
                    'Zkus zadat menší velikost disku nebo vybrat jinou dostupnou lokaci. ' \
                    'Pokud ani jedna možnost nepřipadá v úvahu, obrať se na podporu.'
          }
        }
      end

      before do
        allow(TransactionChains::Vps::Create).to receive(:fire).and_call_original
        ensure_signer_unlocked!
        ensure_numeric_resources!(user: SpecSeed.user, environment: SpecSeed.environment)
        create_user_namespace_map!(SpecSeed.user)
        set_env_config!(
          user: SpecSeed.user,
          environment: SpecSeed.environment,
          attrs: { can_create_vps: true, max_vps_count: 10 }
        )
        fresh_node_status!(SpecSeed.node)
        # A 320 GiB request fits in raw space and brings projected usage to 97%.
        SpecSeed.pool.update!(
          is_open: true,
          max_datasets: 10,
          refquota_check: true,
          state: :online,
          total_space: 1000 * 1024,
          used_space: 650 * 1024,
          available_space: 350 * 1024,
          checked_at: Time.now.utc
        )
        seed_pool_dataset_properties!(SpecSeed.pool)
        header 'Accept-Language', 'en'
      end

      after { header 'Accept-Language', nil }

      def creation_counts
        [Vps, Dataset, DatasetInPool, TransactionChain, Transaction, ClusterResourceUse, ResourceLock]
          .map { |model| model.unscoped.count }
      end

      def expect_placement_error(user, request, message)
        expect do
          as(user) { json_post index_path, vps: request }
        end.not_to(change { creation_counts })

        expect_status(200)
        expect(json).to eq('status' => false, 'message' => message, 'response' => nil, 'errors' => {})
      end

      %w[en cs].each do |language|
        it "localizes an explicit node's storage refusal in #{language}" do
          header 'Accept-Language', language

          expect_placement_error(SpecSeed.admin, storage_payload, storage_messages.fetch(:admin).fetch(language))
        end

        it "localizes an automatic location's storage refusal in #{language}" do
          header 'Accept-Language', language

          expect_placement_error(SpecSeed.user, location_payload, storage_messages.fetch(:member).fetch(language))
        end
      end

      it 'returns member guidance when the pool declines after automatic node selection' do
        allow(VpsAdmin::API::Operations::Node::Pick).to receive(:run).and_return(SpecSeed.node)

        expect_placement_error(SpecSeed.user, location_payload, storage_messages.fetch(:member).fetch('en'))
      end

      it 'keeps the existing no-node error when no nodes qualify in the location' do
        SpecSeed.node.update!(active: false)

        expect_placement_error(SpecSeed.user, location_payload, 'no free node is available in selected environment/location')
      end

      it 'keeps the existing no-node error for a member without permission in the location' do
        set_env_config!(user: SpecSeed.user, environment: SpecSeed.environment, attrs: { can_create_vps: false })

        expect_placement_error(SpecSeed.user, location_payload, 'no free node is available in selected environment/location')
      end

      it 'keeps unexpected pool selection errors opaque and rolls back creation' do
        diagnostic = "no suitable pool available on #{SpecSeed.node.domain_name} for 327680 MiB"
        allow(Pool).to receive(:take_by_node!).and_raise(RuntimeError, diagnostic)

        expect do
          as(SpecSeed.admin) { json_post index_path, vps: storage_payload }
        end.not_to(change { creation_counts })

        expect(Pool).to have_received(:take_by_node!)
        expect_status(500)
        expect(json['status']).to be(false)
        expect(last_response.body).not_to include(diagnostic)
      end

      it 'creates the VPS dataset and queues work when the automatic placement has room' do
        SpecSeed.pool.update!(used_space: 300 * 1024, available_space: 700 * 1024)

        expect do
          as(SpecSeed.user) { json_post index_path, vps: location_payload }
        end.to change(TransactionChain, :count).by(1)

        expect_status(200)
        expect(json['status']).to be(true)
        vps = Vps.find(vps_obj.fetch('id'))
        expect(vps.user).to eq(SpecSeed.user)
        expect(vps.node).to eq(SpecSeed.node)
        expect(vps.dataset_in_pool.pool).to eq(SpecSeed.pool)
        expect(vps.dataset_in_pool.dataset.name).to eq(vps.id.to_s)
        chain = TransactionChains::Vps::Create.order(:id).last!
        expect(chain).to be_queued
        expect(chain.transactions).not_to be_empty
      end
    end

    context 'when non-admin' do
      let(:user_payload) do
        {
          environment: SpecSeed.environment.id,
          hostname: "spec-user-create-#{SecureRandom.hex(4)}",
          os_template: SpecSeed.os_template.id,
          dns_resolver: SpecSeed.dns_resolver.id,
          cpu: 2,
          memory: 1024,
          swap: 512,
          diskspace: 10_000
        }
      end

      before do
        allow(VpsAdmin::API::Operations::Node::Pick).to receive(:run).and_return(SpecSeed.node)
      end

      it 'requires environment or location' do
        as(SpecSeed.user) { json_post index_path, vps: user_payload.except(:environment) }

        expect_status(200)
        expect(json['status']).to be(false)
        expect(response_message).to include('provide either an environment or a location')
      end

      it 'rejects when user cannot create in environment' do
        set_env_config!(
          user: SpecSeed.user,
          environment: SpecSeed.environment,
          attrs: { can_create_vps: false }
        )

        as(SpecSeed.user) { json_post index_path, vps: user_payload }

        expect_status(200)
        expect(json['status']).to be(false)
        expect(response_message).to include('insufficient permission to create a VPS in this environment')
      end

      it_behaves_like 'an action at the VPS count limit' do
        before { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }

        def request_at_count_limit
          json_post index_path, vps: user_payload
        end
      end

      it 'creates VPS for current user' do
        set_env_config!(
          user: SpecSeed.user,
          environment: SpecSeed.environment,
          attrs: { can_create_vps: true, max_vps_count: 10 }
        )

        expect do
          as(SpecSeed.user) { json_post index_path, vps: user_payload }
        end.to change(TransactionChain, :count).by(1)

        expect_status(200)
        expect(json['status']).to be(true)

        record = Vps.find_by!(hostname: user_payload[:hostname])
        expect(record.user_id).to eq(SpecSeed.user.id)
        expect(record.node_id).to eq(SpecSeed.node.id)
      end

      english_shortage = 'Resource allocation error: you only have 0 of CPU in Production left. ' \
                         'VPS can use at most 8 of CPU. Either reconfigure the VPS or contact support ' \
                         'if you need more resources.'
      {
        'cs' => 'Chyba alokace zdroje: V prostředí Production ti zbývá 0 (CPU). VPS může využít nejvýše 8 (CPU). ' \
                'Uprav nastavení VPS nebo se obrať na podporu, pokud potřebuješ víc zdrojů.',
        'en' => english_shortage,
        'de' => english_shortage
      }.each do |language, expected_message|
        it "localizes a rejected CPU allocation for Accept-Language #{language}" do
          allow(TransactionChains::Vps::Create).to receive(:fire).and_call_original
          ensure_signer_unlocked!
          SpecSeed.environment.update!(label: 'Production')
          set_env_config!(
            user: SpecSeed.user,
            environment: SpecSeed.environment,
            attrs: { can_create_vps: true, max_vps_count: 10 }
          )
          vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
          cpu_use = allocate_vps_resource!(vps, :cpu, 8)
          cpu_use.user_cluster_resource.update!(value: 8)
          header 'Accept-Language', language

          expect do
            as(SpecSeed.user) { json_post index_path, vps: user_payload.merge(cpu: 8) }
          end.not_to(change { [Vps.count, ClusterResourceUse.count, TransactionChain.count] })

          expect_status(400)
          expect(json['status']).to be(false)
          expect(response_message).to eq(expected_message)
        ensure
          header 'Accept-Language', nil
        end
      end

      it 'rejects disabled OS templates' do
        disabled_template = create_os_template!(hypervisor_type: :vpsadminos, enabled: false)
        set_env_config!(
          user: SpecSeed.user,
          environment: SpecSeed.environment,
          attrs: { can_create_vps: true, max_vps_count: 10 }
        )

        expect do
          as(SpecSeed.user) do
            json_post index_path, vps: user_payload.merge(os_template: disabled_template.id)
          end
        end.not_to change(TransactionChain, :count)

        expect_status(200)
        expect(json['status']).to be(false)
        expect(response_message).to include('selected os template is disabled')
        expect(VpsAdmin::API::Operations::Node::Pick).not_to have_received(:run)
      end

      it 'rejects DNS resolvers unavailable in the selected node location' do
        resolver = create_dns_resolver!(is_universal: false, location: SpecSeed.other_location)
        set_env_config!(
          user: SpecSeed.user,
          environment: SpecSeed.environment,
          attrs: { can_create_vps: true, max_vps_count: 10 }
        )

        expect do
          as(SpecSeed.user) do
            json_post index_path, vps: user_payload.merge(dns_resolver: resolver.id)
          end
        end.not_to change(Vps, :count)

        expect_status(200)
        expect(json['status']).to be(false)
        expect(response_message).to include('not available')
      end

      it 'passes required_diskspace to node picking for VPS create' do
        set_env_config!(
          user: SpecSeed.user,
          environment: SpecSeed.environment,
          attrs: { can_create_vps: true, max_vps_count: 10 }
        )

        seen = nil
        allow(VpsAdmin::API::Operations::Node::Pick).to receive(:run) do |**kwargs|
          seen = kwargs
          SpecSeed.node
        end

        as(SpecSeed.user) { json_post index_path, vps: user_payload }

        expect_status(200)
        expect(json['status']).to be(true)
        expect(seen[:required_diskspace]).to eq(user_payload[:diskspace])
      end

      it 'uses the OS template cgroup requirement for VPS create node picking' do
        set_env_config!(
          user: SpecSeed.user,
          environment: SpecSeed.environment,
          attrs: { can_create_vps: true, max_vps_count: 10 }
        )
        template = create_os_template!(hypervisor_type: :vpsadminos, cgroup_version: :cgroup_v1)

        seen = nil
        allow(VpsAdmin::API::Operations::Node::Pick).to receive(:run) do |**kwargs|
          seen = kwargs
          SpecSeed.node
        end

        as(SpecSeed.user) do
          json_post index_path, vps: user_payload.merge(
            os_template: template.id,
            cgroup_version: 'cgroup_any'
          )
        end

        expect_status(200)
        expect(json['status']).to be(true)
        expect(seen[:cgroup_version]).to eq('cgroup_v1')
      end

      it 'rejects VPS create cgroup requests that conflict with the OS template' do
        set_env_config!(
          user: SpecSeed.user,
          environment: SpecSeed.environment,
          attrs: { can_create_vps: true, max_vps_count: 10 }
        )
        template = create_os_template!(hypervisor_type: :vpsadminos, cgroup_version: :cgroup_v1)

        as(SpecSeed.user) do
          json_post index_path, vps: user_payload.merge(
            os_template: template.id,
            cgroup_version: 'cgroup_v2'
          )
        end

        expect_status(200)
        expect(json['status']).to be(false)
        expect(response_message).to include('requested cgroup_v2')
        expect(VpsAdmin::API::Operations::Node::Pick).not_to have_received(:run)
      end

      it 'uses default diskspace for node picking when omitted from VPS create' do
        set_env_config!(
          user: SpecSeed.user,
          environment: SpecSeed.environment,
          attrs: { can_create_vps: true, max_vps_count: 10 }
        )

        diskspace = ClusterResource.find_by!(name: 'diskspace')
        record = DefaultObjectClusterResource.find_or_initialize_by(
          environment: SpecSeed.environment,
          cluster_resource: diskspace,
          class_name: 'Vps'
        )
        record.value = 20_480
        record.save!

        expected_default_diskspace =
          VpsAdmin::API::Operations::Utils::PoolSpace.required_new_vps_diskspace!(
            os_template: SpecSeed.os_template,
            diskspace: record.value
          )

        seen = nil
        allow(VpsAdmin::API::Operations::Node::Pick).to receive(:run) do |**kwargs|
          seen = kwargs
          SpecSeed.node
        end

        as(SpecSeed.user) { json_post index_path, vps: user_payload.except(:diskspace) }

        expect_status(200)
        expect(json['status']).to be(true)
        expect(seen[:required_diskspace]).to eq(expected_default_diskspace)
      end

      it 'ignores user and node overrides' do
        set_env_config!(
          user: SpecSeed.user,
          environment: SpecSeed.environment,
          attrs: { can_create_vps: true, max_vps_count: 10 }
        )

        overridden = user_payload.merge(user: SpecSeed.other_user.id, node: SpecSeed.other_node.id)
        as(SpecSeed.user) { json_post index_path, vps: overridden }

        expect_status(200)
        if json['status']
          record = Vps.find_by!(hostname: overridden[:hostname])
          expect(record.user_id).to eq(SpecSeed.user.id)
          expect(record.node_id).to eq(SpecSeed.node.id)
        else
          expect(response_message).to be_a(String)
        end
      end
    end
  end

  describe 'Update' do
    before do
      allow(TransactionChains::Vps::Update).to receive(:fire) do |target, attrs|
        target.assign_attributes(attrs)
        target.save!(validate: false)
        [fake_chain!(TransactionChains::Vps::Update), nil]
      end
    end

    %w[en cs].each do |locale|
      it "returns a localized action error for disabled VPS ownership transfers in #{locale}" do
        allow(TransactionChains::Vps::Update).to receive(:fire).and_call_original
        ensure_signer_unlocked!
        vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
        netif = create_network_interface!(vps, name: 'eth0')
        ip = IpAddress.register(IPAddress.parse('192.0.2.242'),
                                network: SpecSeed.network_v4, prefix: 32, size: 1,
                                user: SpecSeed.user, location: SpecSeed.location)
        ip.update!(network_interface: netif)
        SpecSeed.network_v4.update!(enabled: false)
        header 'Accept-Language', locale

        expect do
          as(SpecSeed.admin) { json_put show_path(vps.id), vps: { user: SpecSeed.other_user.id } }
        end.not_to(change { ip_admission_snapshot })

        expect_disabled_network_error(locale)
      ensure
        header 'Accept-Language', nil
      end
    end

    it 'keeps unexpected VPS transfer failures non-disclosing HTTP500 errors' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      allow(TransactionChains::Vps::Update).to receive(:fire).and_raise(RuntimeError, 'private VPS transfer failure')

      expect do
        as(SpecSeed.admin) { json_put show_path(vps.id), vps: { user: SpecSeed.other_user.id } }
      end.not_to(change { ip_admission_snapshot })

      expect(TransactionChains::Vps::Update).to have_received(:fire)
      expect_status(500)
      expect(json['status']).to be(false)
      expect(last_response.body).not_to include('private VPS transfer failure')
    end

    it 'rejects unauthenticated access' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      json_put show_path(vps.id), vps: { info: 'Updated' }

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'hides updates for other users' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      as(SpecSeed.other_user) { json_put show_path(vps.id), vps: { info: 'Updated' } }

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'allows owner to update start_menu_timeout' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      as(SpecSeed.user) { json_put show_path(vps.id), vps: { start_menu_timeout: 10 } }

      expect_status(200)
      expect(json['status']).to be(true)

      vps.reload
      expect(vps.start_menu_timeout).to eq(10)
    end

    it 'rejects empty payloads' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      as(SpecSeed.user) { json_put show_path(vps.id), vps: {} }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('provide at least one attribute to update')
    end

    it 'keeps hostname when manage_hostname is false' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node, hostname: 'spec-host')

      as(SpecSeed.user) do
        json_put show_path(vps.id), vps: { manage_hostname: false, hostname: 'new-host' }
      end

      expect_status(200)
      expect(json['status']).to be(true)

      vps.reload
      expect(vps.manage_hostname).to be(false)
      expect(vps.hostname).to eq('spec-host')
    end

    it 'requires hostname when manage_hostname is true' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      as(SpecSeed.user) { json_put show_path(vps.id), vps: { manage_hostname: true, hostname: '' } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_errors.keys.map(&:to_s)).to include('hostname')
    end

    it 'rejects DNS resolver from a different location' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      resolver = create_dns_resolver!(is_universal: false, location: SpecSeed.other_location)

      as(SpecSeed.user) { json_put show_path(vps.id), vps: { dns_resolver: resolver.id } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('not available')
    end

    it 'rejects disabled OS template changes' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      template = create_os_template!(hypervisor_type: :vpsadminos, enabled: false)

      expect do
        as(SpecSeed.user) { json_put show_path(vps.id), vps: { os_template: template.id } }
      end.not_to change(TransactionChain, :count)

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('selected os template is disabled')
    end

    it 'rejects hypervisor-incompatible OS template changes' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      template = create_os_template!(hypervisor_type: :openvz)

      expect do
        as(SpecSeed.user) { json_put show_path(vps.id), vps: { os_template: template.id } }
      end.not_to change(TransactionChain, :count)

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('incompatible template')
    end

    it 'rejects cgroup-incompatible OS template changes' do
      ensure_available_node_status!(SpecSeed.node)
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      template = create_os_template!(hypervisor_type: :vpsadminos, cgroup_version: :cgroup_v1)

      expect(SpecSeed.node.cgroup_version).to eq('cgroup_v2')

      expect do
        as(SpecSeed.user) { json_put show_path(vps.id), vps: { os_template: template.id } }
      end.not_to change(TransactionChain, :count)

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('incompatible cgroup version')
    end

    it 'allows clearing dns_resolver with nil' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node, dns_resolver: SpecSeed.dns_resolver)

      as(SpecSeed.user) { json_put show_path(vps.id), vps: { dns_resolver: nil } }

      expect_status(200)
      expect(json['status']).to be(true)
      expect(vps.reload.dns_resolver_id).to be_nil
    end

    it 'allows admin to clear cpu_limit with nil' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      vps.update!(cpu_limit: 400)

      as(SpecSeed.admin) { json_put show_path(vps.id), vps: { cpu_limit: nil } }

      expect_status(200)
      expect(json['status']).to be(true)
      expect(vps.reload.cpu_limit).to be_nil
    end

    it 'rejects swap on vpsAdminOS nodes without swap' do
      node = create_node!(
        name_prefix: 'spec-noswap',
        location: SpecSeed.location,
        role: :node,
        hypervisor_type: :vpsadminos,
        total_swap: 0
      )
      vps = create_vps!(user: SpecSeed.user, node: node)

      as(SpecSeed.user) { json_put show_path(vps.id), vps: { swap: 128 } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('swap is not available')
    end

    it 'accepts swap only while the current Node report has swap' do
      node = create_node!(
        name_prefix: 'spec-observed-swap',
        location: SpecSeed.location,
        role: :node,
        hypervisor_type: :vpsadminos,
        total_swap: 512
      )
      vps = create_vps!(user: SpecSeed.user, node: node)

      as(SpecSeed.user) { json_put show_path(vps.id), vps: { swap: 128 } }

      expect_status(200)
      expect(json['status']).to be(true)

      node.node_current_status.update!(total_swap: 0)
      as(SpecSeed.user) { json_put show_path(vps.id), vps: { swap: 256 } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('swap is not available')
    end

    it 'fails closed before the first Node status report' do
      node = create_node!(
        name_prefix: 'spec-unreported-swap',
        location: SpecSeed.location,
        role: :node,
        hypervisor_type: :vpsadminos,
        total_swap: 512
      )
      node.node_current_status.destroy!
      node.reload
      vps = create_vps!(user: SpecSeed.user, node: node)

      as(SpecSeed.user) { json_put show_path(vps.id), vps: { swap: 128 } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('swap is not available')
    end

    it 'rejects user namespace map from another user' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      other_ns = UserNamespace.create!(
        user: SpecSeed.other_user,
        block_count: 0,
        offset: 200_000,
        size: 1_000
      )
      other_map = UserNamespaceMap.create_direct!(other_ns, 'Other map')

      as(SpecSeed.user) do
        json_put show_path(vps.id), vps: { user_namespace_map: other_map.id }
      end

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('belongs to a different user')
    end

    it 'rejects lowering memory below current usage' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      allocate_vps_resource!(vps, :memory, 1024)
      VpsCurrentStatus.create!(
        vps: vps,
        status: true,
        is_running: true,
        used_memory: 900,
        update_count: 1
      )

      as(SpecSeed.user) { json_put show_path(vps.id), vps: { memory: 800 } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('cannot lower memory limit below current usage')
    end

    it 'allows admin to change VPS owner' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      as(SpecSeed.admin) { json_put show_path(vps.id), vps: { user: SpecSeed.other_user.id } }

      expect_status(200)
      expect(json['status']).to be(true)
      expect(vps.reload.user_id).to eq(SpecSeed.other_user.id)
    end

    it 'rejects resource changes when changing owner' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      as(SpecSeed.admin) do
        json_put show_path(vps.id), vps: { user: SpecSeed.other_user.id, memory: 2048 }
      end

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('resources cannot be changed when changing VPS owner')
    end
  end

  describe 'Delete' do
    before do
      allow_any_instance_of(Vps).to receive(:set_object_state) do |inst, state, **_kwargs| # rubocop:disable RSpec/AnyInstance
        inst.update!(object_state: state)
        [fake_chain!(TransactionChains::Vps::SoftDelete), nil]
      end
    end

    it 'rejects unauthenticated access' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      json_delete show_path(vps.id)

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'hides deletes for other users' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      as(SpecSeed.other_user) { json_delete show_path(vps.id) }

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'soft deletes for owner' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      as(SpecSeed.user) { json_delete show_path(vps.id) }

      expect_status(200)
      expect(json['status']).to be(true)
      expect(vps.reload.object_state).to eq('soft_delete')
    end

    it 'soft deletes suspended VPSes for active owners' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      vps.record_object_state_change(
        :suspended,
        reason: 'spec setup',
        user: SpecSeed.admin
      )

      as(SpecSeed.user) { json_delete show_path(vps.id) }

      expect_status(200)
      expect(json['status']).to be(true)
      expect(vps.reload.object_state).to eq('soft_delete')
    end

    it 'soft deletes for admin by default' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      as(SpecSeed.admin) { json_delete show_path(vps.id) }

      expect_status(200)
      expect(json['status']).to be(true)
      expect(vps.reload.object_state).to eq('soft_delete')
    end

    it 'hard deletes for admin when lazy is false' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      as(SpecSeed.admin) { json_delete show_path(vps.id), vps: { lazy: false } }

      expect_status(200)
      expect(json['status']).to be(true)
      expect(Vps.unscoped.find(vps.id).object_state).to eq('hard_delete')
    end

    it 'ignores lazy for non-admins' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)

      as(SpecSeed.user) { json_delete show_path(vps.id), vps: { lazy: false } }

      expect_status(200)
      if json['status']
        expect(vps.reload.object_state).to eq('soft_delete')
      else
        expect(response_message).to be_a(String)
      end
    end

    context 'when already marked for deletion' do
      let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }

      before do
        vps.record_object_state_change(
          :soft_delete,
          reason: 'spec setup',
          user: SpecSeed.admin,
          expiration: Time.utc(2040, 1, 2, 12, 0, 0),
          remind_after: Time.utc(2040, 1, 1, 12, 0, 0)
        )
      end

      after { header 'Accept-Language', nil }

      %i[user admin].each do |role|
        {
          'en' => 'This VPS is already marked for deletion.',
          'cs' => 'VPS už je označeno ke smazání.'
        }.each do |locale, message|
          it "rejects repeated soft deletion for #{role} in #{locale} without changing lifetime state" do
            header 'Accept-Language', locale
            expect_any_instance_of(Vps).not_to receive(:set_object_state) # rubocop:disable RSpec/AnyInstance

            expect do
              as(SpecSeed.public_send(role)) { json_delete show_path(vps.id) }
            end.not_to(change do
              [
                vps.reload.attributes.slice('object_state', 'expiration_date', 'remind_after_date'),
                ObjectState.where(class_name: 'Vps', row_id: vps.id).count,
                TransactionChain.count
              ]
            end)

            expect_status(200)
            expect(json['status']).to be(false)
            expect(response_message).to eq(message)
          end
        end
      end

      it 'hides repeated deletion from other users' do
        expect_any_instance_of(Vps).not_to receive(:set_object_state) # rubocop:disable RSpec/AnyInstance

        as(SpecSeed.other_user) { json_delete show_path(vps.id) }

        expect_status(404)
        expect(json['status']).to be(false)
      end

      it 'checks maintenance before the repeated deletion error for owners' do
        vps.update!(
          maintenance_lock: MaintenanceLock.maintain_lock(:lock),
          maintenance_lock_reason: 'spec maintenance'
        )
        expect_any_instance_of(Vps).not_to receive(:set_object_state) # rubocop:disable RSpec/AnyInstance

        as(SpecSeed.user) { json_delete show_path(vps.id) }

        expect_status(423)
        expect(json['status']).to be(false)
        expect(response_message).to include('Resource is under maintenance: spec maintenance')
      end

      it 'preserves the admin maintenance exception' do
        vps.update!(
          maintenance_lock: MaintenanceLock.maintain_lock(:lock),
          maintenance_lock_reason: 'spec maintenance'
        )
        expect_any_instance_of(Vps).not_to receive(:set_object_state) # rubocop:disable RSpec/AnyInstance

        as(SpecSeed.admin) { json_delete show_path(vps.id) }

        expect_status(200)
        expect(json['status']).to be(false)
        expect(response_message).to eq('This VPS is already marked for deletion.')
      end

      it 'checks the owner state before the repeated deletion error' do
        SpecSeed.user.record_object_state_change(:suspended, reason: 'spec suspension', user: SpecSeed.admin)
        mark_user_paid_until!(SpecSeed.user)
        expect_any_instance_of(Vps).not_to receive(:set_object_state) # rubocop:disable RSpec/AnyInstance

        as(SpecSeed.user) { json_delete show_path(vps.id) }

        expect_status(200)
        expect(json['status']).to be(false)
        expect(response_message).to eq('Access forbidden: spec suspension')
      end

      it 'still hard deletes for admin when lazy is false' do
        expect_any_instance_of(Vps).to receive(:set_object_state) # rubocop:disable RSpec/AnyInstance
          .with(:hard_delete, reason: 'Deletion requested', expiration: true) do |inst, state, **_kwargs|
            inst.update!(object_state: state)
            [fake_chain!(TransactionChains::Vps::Destroy), nil]
          end

        as(SpecSeed.admin) { json_delete show_path(vps.id), vps: { lazy: false } }

        expect_status(200)
        expect(json['status']).to be(true)
        expect(Vps.unscoped.find(vps.id).object_state).to eq('hard_delete')
      end
    end

    %i[active suspended].each do |state|
      it "preserves HTTP 423 when deletion of an #{state} VPS encounters a resource lock" do
        vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
        vps.record_object_state_change(state, reason: 'spec setup', user: SpecSeed.admin) if state != :active
        allow_any_instance_of(Vps).to receive(:set_object_state) # rubocop:disable RSpec/AnyInstance
          .and_raise(ResourceLocked.new(vps, 'spec pending deletion'))

        as(SpecSeed.user) { json_delete show_path(vps.id) }

        expect_status(423)
        expect(json['status']).to be(false)
        expect(response_message).to eq('Resource is locked. Try again later.')
        expect(vps.reload.object_state).to eq(state.to_s)
      end
    end
  end

  describe 'Lifetimes::Resource' do
    let(:admin) { SpecSeed.admin }
    let(:user_namespace_map) { create_user_namespace_map!(SpecSeed.user) }
    let(:vps) do
      create_vps!(
        user: SpecSeed.user,
        node: SpecSeed.node,
        user_namespace_map: user_namespace_map
      )
    end

    before do
      SpecSeed.user.update!(mailer_enabled: false)
      allow(Vps).to receive(:including_deleted) { Vps.unscoped }
    end

    def set_state(vps, state)
      Vps.unscoped.find(vps.id).record_object_state_change(
        state.to_sym,
        reason: 'spec setup',
        user: admin
      )
    end

    def last_log(vps)
      ObjectState.where(class_name: 'Vps', row_id: vps.id).order(:id).last
    end

    def log_count(vps)
      ObjectState.where(class_name: 'Vps', row_id: vps.id).count
    end

    it 'updates expiration_date without changing state' do
      set_state(vps, :active)
      expiration = Time.utc(2040, 1, 1, 12, 0, 0)

      as(admin) do
        json_put show_path(vps.id), vps: {
          expiration_date: expiration.strftime('%Y-%m-%dT%H:%M:%SZ')
        }
      end

      expect_status(200)
      expect(json['status']).to be(true)

      record = Vps.unscoped.find(vps.id)
      expect(record.object_state).to eq('active')
      expect(record.expiration_date.to_i).to eq(expiration.to_i)
    end

    states = %w[active suspended soft_delete hard_delete deleted]

    states.each do |from|
      states.each do |to|
        next if from == to

        it "handles #{from} -> #{to} transitions" do
          set_state(vps, from)
          before_count = log_count(vps)

          as(admin) do
            json_put show_path(vps.id), vps: {
              object_state: to,
              change_reason: "spec #{from} -> #{to}"
            }
          end

          expect_status(200)

          supported = lifetimes_transition_supported_for?(Vps, from, to)

          if supported
            expect(json['status']).to be(true)
            expect(log_count(vps)).to eq(before_count + 1)
            expect(last_log(vps).state).to eq(to)
          else
            expect(json['status']).to be(false)
            expect(log_count(vps)).to eq(before_count)

            if lifetimes_transition_supported?(from, to)
              expect(response_message).to include('not implemented')
            else
              expect(response_message).to include('cannot leave state')
            end
          end
        end
      end
    end
  end

  describe 'SetMaintenance' do
    let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }

    it 'rejects unauthenticated access' do
      json_post set_maintenance_path(vps.id), vps: { lock: true, reason: 'Spec reason' }

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'forbids normal users' do
      as(SpecSeed.user) do
        json_post set_maintenance_path(vps.id), vps: { lock: true, reason: 'Spec reason' }
      end

      expect_status(403)
      expect(json['status']).to be(false)
    end

    it 'allows admin to lock maintenance' do
      as(SpecSeed.admin) do
        json_post set_maintenance_path(vps.id), vps: { lock: true, reason: 'Spec reason' }
      end

      expect_status(200)
      expect(json['status']).to be(true)

      vps.reload
      expect(vps.maintenance_lock).to eq(MaintenanceLock.maintain_lock(:lock))
      expect(vps.maintenance_lock_reason).to eq('Spec reason')
    end

    it 'allows admin to unlock maintenance' do
      MaintenanceLock.lock_for(vps, user: SpecSeed.admin, reason: 'Spec lock')
                     .lock!(vps)

      as(SpecSeed.admin) do
        json_post set_maintenance_path(vps.id), vps: { lock: false }
      end

      expect_status(200)
      expect(json['status']).to be(true)

      vps.reload
      expect(vps.maintenance_lock).to eq(MaintenanceLock.maintain_lock(:no))
      expect(vps.maintenance_lock_reason).to be_nil
    end

    it 'returns error when already locked' do
      MaintenanceLock.lock_for(vps, user: SpecSeed.admin, reason: 'Spec lock')
                     .lock!(vps)

      as(SpecSeed.admin) do
        json_post set_maintenance_path(vps.id), vps: { lock: true, reason: 'Spec again' }
      end

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('already locked')
    end
  end

  describe 'Start' do
    let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }

    it 'rejects unauthenticated access' do
      json_post start_path(vps.id), vps: {}

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'hides VPS from other users' do
      as(SpecSeed.other_user) { json_post start_path(vps.id), vps: {} }

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'starts VPS for owner' do
      allow(TransactionChains::Vps::Start).to receive(:fire) do |_target|
        [fake_chain!(TransactionChains::Vps::Start), nil]
      end

      expect do
        as(SpecSeed.user) { json_post start_path(vps.id), vps: {} }
      end.to change(TransactionChain, :count).by(1)

      expect_status(200)
      expect(json['status']).to be(true)
    end

    it 'blocks non-admin during maintenance' do
      MaintenanceLock.lock_for(vps, user: SpecSeed.admin, reason: 'Spec lock')
                     .lock!(vps)

      as(SpecSeed.user) { json_post start_path(vps.id), vps: {} }

      expect_status(423)
      expect(json['status']).to be(false)
    end

    it 'allows admin during maintenance' do
      MaintenanceLock.lock_for(vps, user: SpecSeed.admin, reason: 'Spec lock')
                     .lock!(vps)

      allow(TransactionChains::Vps::Start).to receive(:fire) do |_target|
        [fake_chain!(TransactionChains::Vps::Start), nil]
      end

      expect do
        as(SpecSeed.admin) { json_post start_path(vps.id), vps: {} }
      end.to change(TransactionChain, :count).by(1)

      expect_status(200)
      expect(json['status']).to be(true)
    end
  end

  describe 'Stop' do
    let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }

    it 'rejects unauthenticated access' do
      json_post stop_path(vps.id), vps: {}

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'hides VPS from other users' do
      as(SpecSeed.other_user) { json_post stop_path(vps.id), vps: {} }

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'stops VPS for owner' do
      allow(TransactionChains::Vps::Stop).to receive(:fire) do |_target, **_kwargs|
        [fake_chain!(TransactionChains::Vps::Stop), nil]
      end

      expect do
        as(SpecSeed.user) { json_post stop_path(vps.id), vps: {} }
      end.to change(TransactionChain, :count).by(1)

      expect_status(200)
      expect(json['status']).to be(true)
    end

    it 'passes force flag' do
      allow(TransactionChains::Vps::Stop).to receive(:fire).and_return(
        [fake_chain!(TransactionChains::Vps::Stop), nil]
      )

      as(SpecSeed.user) { json_post stop_path(vps.id), vps: { force: true } }

      expect(TransactionChains::Vps::Stop).to have_received(:fire).with(vps, kill: true)
      expect_status(200)
      expect(json['status']).to be(true)
    end
  end

  describe 'Restart' do
    let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }

    it 'rejects unauthenticated access' do
      json_post restart_path(vps.id), vps: {}

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'hides VPS from other users' do
      as(SpecSeed.other_user) { json_post restart_path(vps.id), vps: {} }

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'restarts VPS for owner' do
      allow(TransactionChains::Vps::Restart).to receive(:fire) do |_target, **_kwargs|
        [fake_chain!(TransactionChains::Vps::Restart), nil]
      end

      expect do
        as(SpecSeed.user) { json_post restart_path(vps.id), vps: {} }
      end.to change(TransactionChain, :count).by(1)

      expect_status(200)
      expect(json['status']).to be(true)
    end

    it 'passes force flag' do
      allow(TransactionChains::Vps::Restart).to receive(:fire).and_return(
        [fake_chain!(TransactionChains::Vps::Restart), nil]
      )

      as(SpecSeed.user) { json_post restart_path(vps.id), vps: { force: true } }

      expect(TransactionChains::Vps::Restart).to have_received(:fire).with(vps, kill: true)
      expect_status(200)
      expect(json['status']).to be(true)
    end
  end

  describe 'Passwd' do
    let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }

    it 'rejects unauthenticated access' do
      json_post passwd_path(vps.id), vps: {}

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'hides VPS from other users' do
      as(SpecSeed.other_user) { json_post passwd_path(vps.id), vps: {} }

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'returns generated password' do
      seen = {}
      allow(VpsAdmin::API::Operations::Vps::Passwd).to receive(:run) do |_target, type|
        seen[:type] = type
        [fake_chain!(TransactionChains::Vps::Passwd), 'generated-password']
      end

      as(SpecSeed.user) { json_post passwd_path(vps.id), vps: {} }

      expect_status(200)
      expect(json['status']).to be(true)
      password =
        json.dig('response', 'vps', 'password') ||
        json.dig('response', 'password') ||
        json['password']
      password = json['response'] if password.nil? && json['response'].is_a?(String)
      expect(password).to eq('generated-password')
      expect(seen[:type]).to eq('secure')
    end

    it 'accepts explicit type' do
      seen = {}
      allow(VpsAdmin::API::Operations::Vps::Passwd).to receive(:run) do |_target, type|
        seen[:type] = type
        [fake_chain!(TransactionChains::Vps::Passwd), 'simple-password']
      end

      as(SpecSeed.user) { json_post passwd_path(vps.id), vps: { type: 'simple' } }

      expect_status(200)
      expect(json['status']).to be(true)
      expect(seen[:type]).to eq('simple')
    end
  end

  describe 'Boot' do
    let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }

    it 'rejects unauthenticated access' do
      json_post boot_path(vps.id), vps: { mount_root_dataset: '/rootfs' }

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'hides VPS from other users' do
      as(SpecSeed.other_user) { json_post boot_path(vps.id), vps: { mount_root_dataset: '/rootfs' } }

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'rejects non-vpsadminos nodes' do
      node = create_node!(
        name_prefix: 'spec-openvz',
        location: SpecSeed.location,
        role: :node,
        hypervisor_type: :openvz,
        total_swap: 512
      )
      other_vps = create_vps!(user: SpecSeed.user, node: node)

      as(SpecSeed.user) { json_post boot_path(other_vps.id), vps: { mount_root_dataset: '/rootfs' } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('available only for VPS running on vpsAdminOS')
    end

    it 'rejects invalid mount_root_dataset' do
      as(SpecSeed.user) { json_post boot_path(vps.id), vps: { mount_root_dataset: '../bad' } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_errors.keys.map(&:to_s)).to include('mount_root_dataset')
    end

    it 'rejects disabled templates' do
      disabled = create_os_template!(hypervisor_type: :vpsadminos, enabled: false)

      as(SpecSeed.user) { json_post boot_path(vps.id), vps: { os_template: disabled.id } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('disabled')
    end

    it 'rejects incompatible templates' do
      mismatch = create_os_template!(hypervisor_type: :openvz, enabled: true)

      as(SpecSeed.user) { json_post boot_path(vps.id), vps: { os_template: mismatch.id } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('incompatible template')
    end

    it 'boots VPS with valid params' do
      allow(TransactionChains::Vps::Boot).to receive(:fire) do |_target, _tpl, **_kwargs|
        [fake_chain!(TransactionChains::Vps::Boot), nil]
      end

      expect do
        as(SpecSeed.user) do
          json_post boot_path(vps.id), vps: { mount_root_dataset: '/rootfs' }
        end
      end.to change(TransactionChain, :count).by(1)

      expect_status(200)
      expect(json['status']).to be(true)
    end
  end

  describe 'Reinstall' do
    let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }

    it 'rejects unauthenticated access' do
      json_post reinstall_path(vps.id), vps: {}

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'hides VPS from other users' do
      as(SpecSeed.other_user) { json_post reinstall_path(vps.id), vps: {} }

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'defaults os_template when omitted' do
      seen = {}
      allow(VpsAdmin::API::Operations::Vps::Reinstall).to receive(:run) do |_target, input|
        seen[:os_template] = input[:os_template]
        fake_chain!(TransactionChains::Vps::Reinstall)
      end

      as(SpecSeed.user) { json_post reinstall_path(vps.id), vps: {} }

      expect_status(200)
      expect(json['status']).to be(true)
      expect(seen[:os_template]).to eq(vps.os_template)
    end

    it 'surfaces operation errors' do
      allow(VpsAdmin::API::Operations::Vps::Reinstall).to receive(:run)
        .and_raise(VpsAdmin::API::Exceptions::OperationError.new('boom'))

      as(SpecSeed.user) { json_post reinstall_path(vps.id), vps: {} }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('boom')
    end
  end

  describe 'Migrate' do
    let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }
    let(:record_not_found) do
      exception = ActiveRecord::RecordNotFound.new('synthetic migration lookup failed')
      exception.set_backtrace([
                                'spec/migration_dependency.rb:12:in `find`',
                                'spec/migrate.rb:34:in `run`'
                              ])
      exception
    end
    let(:target_node) do
      create_node!(
        name_prefix: 'spec-migrate',
        location: SpecSeed.location,
        role: :node,
        hypervisor_type: :vpsadminos
      )
    end

    it 'rejects unauthenticated access' do
      json_post migrate_path(vps.id), vps: { node: target_node.id }

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'forbids normal users' do
      as(SpecSeed.user) { json_post migrate_path(vps.id), vps: { node: target_node.id } }

      expect_status(403)
      expect(json['status']).to be(false)
    end

    it 'forbids support users' do
      as(SpecSeed.support) { json_post migrate_path(vps.id), vps: { node: target_node.id } }

      expect_status(403)
      expect(json['status']).to be(false)
    end

    it 'rejects migrating to the same node' do
      as(SpecSeed.admin) { json_post migrate_path(vps.id), vps: { node: SpecSeed.node.id } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('already is on this very node')
    end

    it 'rejects non-hypervisor nodes' do
      storage = create_node!(
        name_prefix: 'spec-storage',
        location: SpecSeed.location,
        role: :storage,
        hypervisor_type: :vpsadminos
      )

      as(SpecSeed.admin) { json_post migrate_path(vps.id), vps: { node: storage.id } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('target node is not a hypervisor')
    end

    it 'requires finish_weekday and finish_minutes together' do
      as(SpecSeed.admin) do
        json_post migrate_path(vps.id), vps: { node: target_node.id, finish_weekday: 1 }
      end

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_errors.keys.map(&:to_s)).to include('finish_weekday', 'finish_minutes')
    end

    it 'rejects finish config with maintenance_window' do
      as(SpecSeed.admin) do
        json_post migrate_path(vps.id), vps: {
          node: target_node.id,
          finish_weekday: 1,
          finish_minutes: 60,
          maintenance_window: true
        }
      end

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_errors.keys.map(&:to_s)).to include('maintenance_window')
    end

    it 'migrates for admin' do
      allow(VpsAdmin::API::Operations::Vps::Migrate).to receive(:run) do |_target, _input|
        fake_chain!(TransactionChains::Vps::Migrate::Base)
      end

      as(SpecSeed.admin) { json_post migrate_path(vps.id), vps: { node: target_node.id } }

      expect_status(200)
      expect(json['status']).to be(true)
    end

    it 'logs record lookup failures outside the test environment' do
      allow(VpsAdmin::API::Operations::Vps::Migrate).to receive(:run).and_raise(record_not_found)

      expect do
        with_env(RACK_ENV: 'production') do
          as(SpecSeed.admin) { json_post migrate_path(vps.id), vps: { node: target_node.id } }
        end
      end.to output(
        a_string_including(
          '[vpsAdmin API] Action failed: ActiveRecord::RecordNotFound: synthetic migration lookup failed',
          "\tspec/migration_dependency.rb:12:in `find`",
          "\tspec/migrate.rb:34:in `run`"
        )
      ).to_stderr

      expect_status(404)
      expect(json['status']).to be(false)
      expect(response_message).to eq('object not found')
    end

    it 'does not log record lookup failures in the test environment' do
      allow(VpsAdmin::API::Operations::Vps::Migrate).to receive(:run).and_raise(record_not_found)

      expect do
        as(SpecSeed.admin) { json_post migrate_path(vps.id), vps: { node: target_node.id } }
      end.not_to output.to_stderr

      expect_status(404)
      expect(json['status']).to be(false)
      expect(response_message).to eq('object not found')
    end
  end

  describe 'Clone' do
    let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node, hostname: 'spec-src') }
    let(:destination_node) do
      create_node!(
        name_prefix: 'spec-clone',
        location: SpecSeed.location,
        role: :node,
        hypervisor_type: :vpsadminos
      )
    end

    before do
      allow(VpsAdmin::API::Operations::Node::Pick).to receive(:run).and_return(destination_node)
    end

    it 'rejects unauthenticated access' do
      json_post clone_path(vps.id), vps: { environment: SpecSeed.environment.id }

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'hides VPS from other users' do
      as(SpecSeed.other_user) do
        json_post clone_path(vps.id), vps: { environment: SpecSeed.environment.id }
      end

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'requires environment, location or node' do
      as(SpecSeed.user) { json_post clone_path(vps.id), vps: {} }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('provide environment, location or node')
    end

    it_behaves_like 'an action at the VPS count limit' do
      def request_at_count_limit
        json_post clone_path(vps.id), vps: { environment: SpecSeed.environment.id }
      end
    end

    it 'clones VPS for owner with picked node' do
      set_env_config!(
        user: SpecSeed.user,
        environment: SpecSeed.environment,
        attrs: { can_create_vps: true, max_vps_count: 10 }
      )

      location_suffix = SecureRandom.hex(3)
      address_location = Location.create!(
        label: "clone-address-#{location_suffix}",
        environment: SpecSeed.environment,
        domain: "clone-address-#{location_suffix}.test",
        has_ipv6: false,
        remote_console_server: '',
        description: 'Clone address location'
      )
      shared_network = Network.create!(
        label: "clone-shared-#{location_suffix}",
        ip_version: 4,
        address: "198.51.#{SecureRandom.random_number(200)}.0",
        prefix: 24,
        role: :public_access,
        managed: true,
        split_access: :no_access,
        split_prefix: 32,
        purpose: :any,
        primary_location: address_location
      )
      LocationNetwork.create!(
        location: address_location,
        network: shared_network,
        primary: true,
        priority: 10,
        autopick: true,
        userpick: true
      )
      LocationNetwork.create!(
        location: destination_node.location,
        network: shared_network,
        primary: false,
        priority: 20,
        autopick: true,
        userpick: true
      )

      pick_input = nil
      fire_input = nil
      allow(VpsAdmin::API::Operations::Utils::PoolSpace)
        .to receive(:required_dataset_tree_diskspace)
        .with(vps.dataset_in_pool)
        .and_return(4_096)
      allow(VpsAdmin::API::Operations::Node::Pick).to receive(:run) do |**kwargs|
        pick_input = kwargs
        destination_node
      end

      allow(TransactionChains::Vps::Clone).to receive(:chain_for) do |_src, _dst|
        class_double(TransactionChains::Vps::Clone::OsToOs).tap do |chain|
          allow(chain).to receive(:fire) do |_src_vps, node, input|
            fire_input = { node: node, input: input.dup }
            cloned = create_vps!(user: input[:user], node: node, hostname: input[:hostname])
            [fake_chain!(TransactionChains::Vps::Clone::OsToOs), cloned]
          end
        end
      end

      as(SpecSeed.user) do
        json_post clone_path(vps.id), vps: {
          environment: SpecSeed.environment.id,
          address_location: address_location.id,
          stop: false,
          dataset_plans: false,
          resources: false,
          features: false,
          keep_snapshots: true
        }
      end

      expect_status(200)
      expect(json['status']).to be(true)

      cloned_id = vps_obj['id']
      expect(Vps.where(id: cloned_id)).to exist
      expect(Vps.find(cloned_id).user_id).to eq(SpecSeed.user.id)
      expect(pick_input.fetch(:required_diskspace)).to eq(4_096)
      expect(fire_input.fetch(:node)).to eq(destination_node)
      expect(fire_input.fetch(:input)).to include(
        user: SpecSeed.user,
        hostname: "#{vps.hostname}-#{vps.id}-clone",
        stop: false,
        dataset_plans: false,
        resources: false,
        features: false,
        keep_snapshots: true
      )
      expect(fire_input.fetch(:input).fetch(:address_location)).to eq(address_location)
    end

    it 'allows admin to clone to explicit node' do
      seen = nil
      allow(TransactionChains::Vps::Clone).to receive(:chain_for).with(vps, destination_node) do
        class_double(TransactionChains::Vps::Clone::OsToOs).tap do |chain|
          allow(chain).to receive(:fire) do |_src_vps, node, input|
            seen = { node: node, input: input.dup }
            cloned = create_vps!(user: input[:user], node: node, hostname: input[:hostname])
            [fake_chain!(TransactionChains::Vps::Clone::OsToOs), cloned]
          end
        end
      end

      as(SpecSeed.admin) do
        json_post clone_path(vps.id), vps: {
          node: destination_node.id,
          user: SpecSeed.other_user.id,
          hostname: 'admin-clone'
        }
      end

      expect_status(200)
      expect(json['status']).to be(true)
      expect(seen.fetch(:node)).to eq(destination_node)
      expect(seen.fetch(:input)).to include(
        user: SpecSeed.other_user,
        hostname: 'admin-clone'
      )
    end

    it 'forces non-admin clone ownership to the current user' do
      set_env_config!(
        user: SpecSeed.user,
        environment: SpecSeed.environment,
        attrs: { can_create_vps: true, max_vps_count: 10 }
      )

      seen = nil
      allow(TransactionChains::Vps::Clone).to receive(:chain_for) do |_src, _dst|
        class_double(TransactionChains::Vps::Clone::OsToOs).tap do |chain|
          allow(chain).to receive(:fire) do |_src_vps, node, input|
            seen = input.dup
            cloned = create_vps!(user: input[:user], node: node, hostname: input[:hostname])
            [fake_chain!(TransactionChains::Vps::Clone::OsToOs), cloned]
          end
        end
      end

      as(SpecSeed.user) do
        json_post clone_path(vps.id), vps: {
          environment: SpecSeed.environment.id,
          user: SpecSeed.other_user.id,
          hostname: 'owner-should-stay-current'
        }
      end

      expect_status(200)
      expect(json['status']).to be(true)
      expect(seen.fetch(:user)).to eq(SpecSeed.user)
    end
  end

  describe 'SwapWith' do
    it 'rejects unauthenticated access' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      other_vps = create_vps!(user: SpecSeed.user, node: SpecSeed.other_node)

      json_post swap_with_path(vps.id), vps: { vps: other_vps.id }

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'hides VPS from other users' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      other_vps = create_vps!(user: SpecSeed.user, node: SpecSeed.other_node)

      as(SpecSeed.other_user) { json_post swap_with_path(vps.id), vps: { vps: other_vps.id } }

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'rejects swapping across different owners' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      other_vps = create_vps!(user: SpecSeed.other_user, node: SpecSeed.other_node)

      as(SpecSeed.user) { json_post swap_with_path(vps.id), vps: { vps: other_vps.id } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('access denied')
    end

    it 'rejects swap within one location' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node, hostname: 'spec-swap-a')
      other_vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node, hostname: 'spec-swap-b')

      as(SpecSeed.user) { json_post swap_with_path(vps.id), vps: { vps: other_vps.id } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('swap within one location is not needed')
    end

    it 'swaps VPSes across locations' do
      vps = create_vps!(user: SpecSeed.user, node: SpecSeed.node)
      other_vps = create_vps!(user: SpecSeed.user, node: SpecSeed.other_node)

      allow(TransactionChains::Vps::Swap).to receive(:fire) do |_src, _dst, _input|
        [fake_chain!(TransactionChains::Vps::Swap), nil]
      end

      expect do
        as(SpecSeed.user) { json_post swap_with_path(vps.id), vps: { vps: other_vps.id } }
      end.to change(TransactionChain, :count).by(1)

      expect_status(200)
      expect(json['status']).to be(true)
    end
  end

  describe 'Replace' do
    let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }

    it 'rejects unauthenticated access' do
      json_post replace_path(vps.id), vps: {}

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'forbids normal users' do
      as(SpecSeed.user) { json_post replace_path(vps.id), vps: {} }

      expect_status(403)
      expect(json['status']).to be(false)
    end

    it 'allows admin to replace VPS' do
      expiration = Time.utc(2042, 1, 2, 3, 4, 5)
      seen = nil
      allow(TransactionChains::Vps::Replace).to receive(:chain_for).with(vps, vps.node) do
        class_double(TransactionChains::Vps::Replace::Os).tap do |chain|
          allow(chain).to receive(:fire) do |_src_vps, node, input|
            seen = { node: node, input: input.dup }
            replaced = create_vps!(user: vps.user, node: node, hostname: "spec-replace-#{SecureRandom.hex(4)}")
            [fake_chain!(TransactionChains::Vps::Replace::Os), replaced]
          end
        end
      end

      as(SpecSeed.admin) do
        json_post replace_path(vps.id), vps: {
          start: false,
          expiration_date: expiration.strftime('%Y-%m-%dT%H:%M:%SZ'),
          reason: 'spec reason'
        }
      end

      expect_status(200)
      expect(json['status']).to be(true)
      expect(Vps.where(id: vps_obj['id'])).to exist
      expect(seen.fetch(:node)).to eq(vps.node)
      expect(seen.fetch(:input)).to include(
        start: false,
        preserve_backups: true,
        preserve_backup_history: true,
        reason: 'spec reason'
      )
      expect(seen.fetch(:input).fetch(:expiration_date)).to be_within(1).of(expiration)
    end

    it 'passes explicit target node and backup preferences through to replace chain' do
      target_node = create_node!(
        name_prefix: 'spec-replace',
        location: SpecSeed.location,
        role: :node,
        hypervisor_type: :vpsadminos
      )
      seen = nil

      allow(TransactionChains::Vps::Replace).to receive(:chain_for).with(vps, target_node) do
        class_double(TransactionChains::Vps::Replace::Os).tap do |chain|
          allow(chain).to receive(:fire) do |_src_vps, node, input|
            seen = { node: node, input: input.dup }
            replaced = create_vps!(user: vps.user, node: node, hostname: "spec-replace-#{SecureRandom.hex(4)}")
            [fake_chain!(TransactionChains::Vps::Replace::Os), replaced]
          end
        end
      end

      as(SpecSeed.admin) do
        json_post replace_path(vps.id), vps: {
          node: target_node.id,
          start: true,
          preserve_backups: false,
          preserve_backup_history: false,
          reason: 'explicit node'
        }
      end

      expect_status(200)
      expect(json['status']).to be(true)
      expect(seen.fetch(:node)).to eq(target_node)
      expect(seen.fetch(:input)).to include(
        start: true,
        preserve_backups: false,
        preserve_backup_history: false,
        reason: 'explicit node'
      )
    end
  end

  describe 'DeployPublicKey' do
    let!(:vps) { create_vps!(user: SpecSeed.user, node: SpecSeed.node) }
    let!(:key) { create_public_key!(user: SpecSeed.user) }

    it 'rejects unauthenticated access' do
      json_post deploy_public_key_path(vps.id), vps: { public_key: key.id }

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'hides VPS from other users' do
      as(SpecSeed.other_user) { json_post deploy_public_key_path(vps.id), vps: { public_key: key.id } }

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'deploys public key for owner' do
      allow(TransactionChains::Vps::DeployPublicKey).to receive(:fire) do |_target, _key|
        [fake_chain!(TransactionChains::Vps::DeployPublicKey), nil]
      end

      expect do
        as(SpecSeed.user) { json_post deploy_public_key_path(vps.id), vps: { public_key: key.id } }
      end.to change(TransactionChain, :count).by(1)

      expect_status(200)
      expect(json['status']).to be(true)
    end

    it 'rejects public keys owned by another user' do
      foreign_key = create_public_key!(user: SpecSeed.other_user)
      allow(TransactionChains::Vps::DeployPublicKey).to receive(:fire)

      as(SpecSeed.user) do
        json_post deploy_public_key_path(vps.id), vps: { public_key: foreign_key.id }
      end

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('access denied')
      expect(TransactionChains::Vps::DeployPublicKey).not_to have_received(:fire)
    end
  end

  private

  def with_current_user(user)
    prev = ::User.current
    ::User.current = user
    yield
  ensure
    ::User.current = prev
  end

  def pool_for_node(node)
    return SpecSeed.pool if node.id == SpecSeed.node.id
    return SpecSeed.other_pool if node.id == SpecSeed.other_node.id

    Pool.find_by(node: node) || create_pool!(node: node)
  end

  def create_pool!(node:, label: nil)
    suffix = SecureRandom.hex(4)

    pool = Pool.new(
      node: node,
      label: label || "Spec Pool #{suffix}",
      filesystem: "spec_pool_#{suffix}",
      role: :hypervisor
    )
    pool.save!
    pool
  end

  def create_dataset_in_pool!(pool:, user: SpecSeed.user)
    dataset = nil

    with_current_user(SpecSeed.admin) do
      dataset = Dataset.create!(
        name: "spec-#{SecureRandom.hex(4)}",
        user: user,
        user_editable: true,
        user_create: true,
        user_destroy: true,
        object_state: :active
      )
    end

    dip = DatasetInPool.create!(
      dataset: dataset,
      pool: pool,
      confirmed: :confirmed
    )
    allocate_dip_diskspace!(dip, user: user, value: 4_096)
    dip
  end

  def create_vps!(user:, node:, hostname: nil, os_template: SpecSeed.os_template,
                  dns_resolver: SpecSeed.dns_resolver, dataset_in_pool: nil, user_namespace_map: nil)
    dataset_in_pool ||= create_dataset_in_pool!(pool: pool_for_node(node), user: user)

    vps = Vps.new(
      user: user,
      node: node,
      hostname: hostname || "spec-vps-#{SecureRandom.hex(4)}",
      os_template: os_template,
      dns_resolver: dns_resolver,
      dataset_in_pool: dataset_in_pool,
      object_state: :active,
      confirmed: :confirmed,
      user_namespace_map: user_namespace_map
    )

    with_current_user(SpecSeed.admin) do
      vps.save!
    end

    vps
  rescue ActiveRecord::RecordInvalid
    vps.save!(validate: false)
    vps
  end

  def create_user_namespace_map!(user)
    user_ns = UserNamespace.create!(
      user: user,
      block_count: 0,
      offset: 100_000,
      size: 1_000
    )
    user_map = UserNamespaceMap.create_direct!(user_ns, "Spec map #{SecureRandom.hex(3)}")

    %i[uid gid].each do |kind|
      UserNamespaceMapEntry.create!(
        user_namespace_map: user_map,
        kind: kind,
        vps_id: 0,
        ns_id: 0,
        count: 1
      )
    end

    user_map
  end

  def create_node!(name_prefix:, location:, role: :node, hypervisor_type: :vpsadminos, total_swap: 512)
    suffix = SecureRandom.hex(3)

    node = Node.create!(
      name: "#{name_prefix}-#{suffix}",
      location: location,
      role: role,
      hypervisor_type: hypervisor_type,
      ip_addr: random_ipv4,
      max_vps: role == :node ? 10 : nil,
      cpus: 2,
      total_memory: 2048,
      total_swap: total_swap,
      active: true
    )
    NodeCurrentStatus.create!(
      node:,
      vpsadmin_version: 'spec',
      update_count: 1,
      cpus: 2,
      total_memory: 2048,
      total_swap:,
      cgroup_version: :cgroup_v2
    )
    node
  end

  def create_os_template!(hypervisor_type:, enabled: true, cgroup_version: :cgroup_any)
    suffix = SecureRandom.hex(4)

    OsTemplate.create!(
      os_family: SpecSeed.os_family,
      label: "Spec Template #{suffix}",
      distribution: 'specos',
      version: '1',
      arch: 'x86_64',
      vendor: 'spec',
      variant: 'base',
      hypervisor_type: hypervisor_type,
      cgroup_version: cgroup_version,
      enabled: enabled,
      config: {}
    )
  end

  def create_dns_resolver!(is_universal:, location: nil, ip_version: 4)
    suffix = SecureRandom.hex(4)

    DnsResolver.create!(
      addrs: "192.0.2.#{100 + SecureRandom.random_number(80)}",
      label: "Spec DNS #{suffix}",
      is_universal: is_universal,
      location: location,
      ip_version: ip_version
    )
  end

  def create_public_key!(user:)
    UserPublicKey.create!(
      user: user,
      label: 'Spec Key',
      key: 'ssh-ed25519 aGVsbG8= spec@test',
      auto_add: false
    )
  end

  def set_env_config!(user:, environment:, attrs:)
    config = EnvironmentUserConfig.find_by!(user: user, environment: environment)
    config.update!(attrs)
    config
  end

  def ensure_user_cluster_resource!(user:, environment:, resource:, value: 10_000)
    cluster_resource = ClusterResource.find_by!(name: resource.to_s)
    record = UserClusterResource.find_or_initialize_by(
      user: user,
      environment: environment,
      cluster_resource: cluster_resource
    )
    record.value = value if record.new_record? || record.value.to_i < value
    record.save! if record.changed?
    record
  end

  def allocate_vps_resource!(vps, resource, value)
    ensure_user_cluster_resource!(
      user: vps.user,
      environment: vps.node.location.environment,
      resource: resource
    )
    vps.reallocate_resource!(
      resource,
      value,
      user: vps.user,
      save: true,
      confirmed: ::ClusterResourceUse.confirmed(:confirmed)
    )
  end

  def allocate_dip_diskspace!(dip, user:, value:)
    ensure_user_cluster_resource!(
      user: user,
      environment: dip.pool.node.location.environment,
      resource: :diskspace,
      value: [value * 2, 10_000].max
    )

    with_current_user(SpecSeed.admin) do
      dip.allocate_resource!(
        :diskspace,
        value,
        user: user,
        confirmed: ClusterResourceUse.confirmed(:confirmed),
        admin_override: true
      )
    end
  end
end
