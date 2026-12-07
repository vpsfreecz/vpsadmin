import ../../make-test.nix (
  { pkgs, ... }@args:
  let
    seed = import ../../../api/db/seeds/test.nix;
    adminUser = seed.adminUser;
    clusterSeed = import ../../../api/db/seeds/test-2-node.nix;
    node1Seed = clusterSeed.nodes.node1;
    node2Seed = clusterSeed.nodes.node2;
    common = import ./remote-common.nix {
      adminUserId = adminUser.id;
      node1Id = node1Seed.id;
      node2Id = node2Seed.id;
    };
  in
  {
    name = "storage-complex-destroy-order";
    schedulingCost = 20;

    description = ''
      Build a complex multi-tree remote backup topology and verify that backup
      dataset destroy stays dependency-safe across tree switches.
    '';

    tags = [
      "ci"
      "vpsadmin"
      "storage"
    ];

    machines = import ../../machines/cluster/2-node.nix args;

    testScript = common + ''
      describe 'destroying a complex multi-tree backup topology',
               order: :defined do
        it(
          'creates a VPS with primary storage on node1 and backup storage ' \
          'on node2'
        ) do
          @setup = create_remote_backup_vps(
            services,
            primary_node: node1,
            backup_node: node2,
            admin_user_id: admin_user_id,
            primary_node_id: node1_id,
            backup_node_id: node2_id,
            hostname: 'storage-complex-destroy',
            primary_pool_fs: primary_pool_fs,
            backup_pool_fs: backup_pool_fs
          )
        end

        it(
          'destroys the backup dataset in dependency-safe order across ' \
          'tree switches'
        ) do
          build_complex_multi_tree_topology(
            services,
            admin_user_id: admin_user_id,
            dataset_id: @setup.fetch('dataset_id'),
            src_dip_id: @setup.fetch('src_dip_id'),
            dst_dip_id: @setup.fetch('dst_dip_id'),
            vps_id: @setup.fetch('vps_id'),
            label_prefix: 'complex-destroy'
          )

          report_before = backup_topology_report(
            services,
            backup_node: node2,
            dst_dip_id: @setup.fetch('dst_dip_id'),
            backup_dataset_path: @setup.fetch('backup_dataset_path')
          )

          expect(report_before.fetch('db').fetch('trees').count).to be >= 2

          # Known bad behaviour is usually ZFS refusing to destroy a snapshot
          # while another snapshot or clone still depends on it.
          response = destroy_backup_dataset(
            services,
            admin_user_id: admin_user_id,
            dip_id: @setup.fetch('dst_dip_id')
          )
          wait_for_chain_states_local(
            services,
            response.fetch('chain_id'),
            %i[done failed fatal resolved]
          )

          final_state = services.mariadb_scalar(
            sql:
              "SELECT state FROM transaction_chains " \
              "WHERE id = #{response.fetch('chain_id')}"
          ).to_i
          failure_details = chain_failure_details(
            services,
            response.fetch('chain_id')
          )
          failures = failed_chain_transactions(
            services,
            response.fetch('chain_id')
          )
          tree_count = services.mariadb_scalar(
            sql:
              "SELECT COUNT(*) FROM dataset_trees " \
              "WHERE dataset_in_pool_id = #{@setup.fetch('dst_dip_id')}"
          ).to_i
          branch_count = services.mariadb_scalar(
            sql: <<~SQL
              SELECT COUNT(*)
              FROM branches b
              INNER JOIN dataset_trees t ON t.id = b.dataset_tree_id
              WHERE t.dataset_in_pool_id = #{@setup.fetch('dst_dip_id')}
            SQL
          ).to_i
          sip_count = services.mariadb_scalar(
            sql:
              "SELECT COUNT(*) FROM snapshot_in_pools " \
              "WHERE dataset_in_pool_id = #{@setup.fetch('dst_dip_id')}"
          ).to_i
          entry_count = services.mariadb_scalar(
            sql: <<~SQL
              SELECT COUNT(*)
              FROM snapshot_in_pool_in_branches e
              INNER JOIN snapshot_in_pools sip ON sip.id = e.snapshot_in_pool_id
              WHERE sip.dataset_in_pool_id = #{@setup.fetch('dst_dip_id')}
            SQL
          ).to_i

          failure_message = "actual failures: #{failure_details.inspect}"

          expect(final_state).to eq(
            services.class::CHAIN_STATES[:done]
          ), failure_message
          expect(
            node2.zfs_exists?(
              @setup.fetch('backup_dataset_path'),
              type: 'filesystem',
              timeout: 30
            )
          ).to be(false)
          expect(tree_count).to eq(0)
          expect(branch_count).to eq(0)
          expect(sip_count).to eq(0)
          expect(entry_count).to eq(0)
          expect(failures).to eq([]), failure_message
          expect(failure_details).to eq([]), failure_message
        end
      end
    '';
  }
)
