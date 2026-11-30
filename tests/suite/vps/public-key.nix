import ../../make-test.nix (
  { pkgs, ... }@args:
  let
    seed = import ../../../api/db/seeds/test.nix;
    adminUser = seed.adminUser;
    clusterSeed = import ../../../api/db/seeds/test-1-node.nix;
    nodeSeed = clusterSeed.nodes.node;
    common = import ../storage/remote-common.nix {
      adminUserId = adminUser.id;
      node1Id = nodeSeed.id;
      node2Id = nodeSeed.id;
      manageCluster = false;
    };
  in
  {
    name = "vps-public-key";

    description = ''
      Deploy a standalone public SSH key to a running VPS and verify that the
      requested key occurs exactly once in root's authorized_keys.
    '';

    tags = [
      "ci"
      "vpsadmin"
      "vps"
    ];

    machines = import ../../machines/cluster/1-node.nix args;

    testScript = common + ''
      configure_examples do |config|
        config.default_order = :defined
      end

      before(:suite) do
        [services, node].each(&:start)
        services.wait_for_vpsadmin_api
        wait_for_running_nodectld(node)
        wait_for_node_ready(services, node1_id)
        services.unlock_transaction_signing_key(passphrase: 'test')
      end

      describe 'standalone public-key deployment', order: :defined do
        it 'deploys the requested key exactly once' do
          pool = create_pool(
            services,
            node_id: node1_id,
            label: 'vps-standalone-deploy',
            filesystem: primary_pool_fs,
            role: 'hypervisor'
          )
          wait_for_pool_online(services, pool.fetch('id'))

          vps = create_vps(
            services,
            admin_user_id: admin_user_id,
            node_id: node1_id,
            hostname: 'vps-standalone-deploy'
          )

          services.vpsadminctl.succeeds(args: ['vps', 'start', vps.fetch('id').to_s])
          wait_for_vps_on_node(services, vps_id: vps.fetch('id'), node_id: node1_id, running: true)

          public_key = deploy_user_public_key(
            services,
            admin_user_id: admin_user_id,
            user_id: admin_user_id,
            label: 'Standalone Deploy Key',
            key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFphase2standalone phase2-standalone@test'
          )
          key_response = vps_deploy_public_key(
            services,
            admin_user_id: admin_user_id,
            vps_id: vps.fetch('id'),
            public_key_id: public_key.fetch('id')
          )
          key_audit, = expect_chain_done(
            services,
            key_response,
            label: 'standalone-public-key',
            expected_handles: [tx_types(services).fetch('vps_deploy_public_key')]
          )

          authorized_keys = nil
          wait_until_block_succeeds(name: "public key deployed to VPS #{vps.fetch('id')}") do
            authorized_keys = vps_authorized_keys_lines(node, vps_id: vps.fetch('id'), timeout: 120)
            authorized_keys.count(public_key.fetch('key')) == 1
          end

          expect(authorized_keys.count(public_key.fetch('key'))).to eq(1), key_audit.inspect

          services.vpsadminctl.succeeds(args: ['vps', 'stop', vps.fetch('id').to_s])
          wait_for_vps_on_node(services, vps_id: vps.fetch('id'), node_id: node1_id, running: false)
        end
      end
    '';
  }
)
