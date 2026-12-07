import ../../make-test.nix (
  { pkgs, ... }@args:
  let
    seed = import ../../../api/db/seeds/test.nix;
    clusterSeed = import ../../../api/db/seeds/test-1-node.nix;
    common = import ../storage/remote-common.nix {
      adminUserId = seed.adminUser.id;
      node1Id = clusterSeed.nodes.node.id;
      node2Id = clusterSeed.nodes.node.id;
      manageCluster = false;
    };
    cloudInitDiagnostics = ''
      def cloud_init_snapshot(vps, format, token, phase:)
        label = "vps=#{vps.fetch('id')} format=#{format} token=#{token} phase=#{phase}"
        puts "CLOUD_INIT_DIAGNOSTIC_BEGIN #{label}"
        _, output = vps_exec(node, vps_id: vps.fetch('id'), timeout: 60, command: <<~SH)
          capture() {
            printf '\\nCOMMAND: %s\\n' "$*"
            "$@" 2>&1
            printf '\\nEXIT: %s\\n' "$?"
          }
          capture cloud-init status --long
          capture cloud-init --version
          for unit in cloud-init-local cloud-init cloud-init-main cloud-init-network cloud-config cloud-final; do
            capture systemctl show "$unit.service" \
              -p LoadState -p ActiveState -p SubState -p Result -p ExecMainStatus \
              -p ConditionResult -p AssertResult
          done
          capture journalctl --boot --no-pager --lines=120 \
            -u cloud-init-local -u cloud-init -u cloud-init-main \
            -u cloud-init-network -u cloud-config -u cloud-final
          for file in /run/cloud-init/status.json /var/lib/cloud/data/status.json /var/lib/cloud/data/result.json; do
            capture tail -c 8192 "$file"
          done
          capture tail -n 40 /run/cloud-init/ds-identify.log
          capture stat /etc/cloud/cloud-init.disabled /var/lib/cloud/seed/nocloud \
            /var/lib/cloud/seed/nocloud/meta-data /var/lib/cloud/seed/nocloud/network-config \
            /var/lib/cloud/seed/nocloud/user-data
          capture head -n 1 /var/lib/cloud/seed/nocloud/user-data
        SH
        puts output
      rescue StandardError, RSpec::Expectations::ExpectationNotMetError => error
        puts("CLOUD_INIT_DIAGNOSTIC_ERROR #{label} #{error.class}: #{error.message}") rescue nil
      ensure
        puts("CLOUD_INIT_DIAGNOSTIC_END #{label}") rescue nil
      end

    '';
    bootstrap =
      selector:
      common
      + ''
        require 'securerandom'
        require 'yaml'

        configure_examples do |config|
          config.default_order = :defined
        end

        before(:suite) do
          [services, node].each(&:start)
          services.wait_for_vpsadmin_api
          wait_for_running_nodectld(node)
          wait_for_node_ready(services, node1_id)
          begin
            services.unlock_transaction_signing_key(passphrase: 'test')
          rescue OsVm::CommandFailed => error
            raise unless error.message.include?('Action failed: already unlocked')
          end

          # Named scripts share the cluster and database. Reuse only this pool.
          pool = services.api_ruby_json(code: <<~RUBY)
            pool = Pool.find_by(node_id: #{node1_id}, filesystem: #{primary_pool_fs.inspect})
            puts JSON.dump(pool && { id: pool.id, role: pool.role })
          RUBY
          if pool
            expect(pool.fetch('role')).to eq('hypervisor')
          else
            pool = create_pool(
              services,
              node_id: node1_id,
              label: 'vps-user-data',
              filesystem: primary_pool_fs,
              role: 'hypervisor'
            )
          end
          wait_for_pool_online(services, pool.fetch('id'))
        ${
          pkgs.lib.optionalString (selector != "script") ''
            # The installer uses this VPS's network before its first normal start.
            @cloud_init_dns_resolver_id = services.api_ruby_json(code: <<~RUBY)
              #{api_session_prelude(admin_user_id)}

              location = Node.find(#{node1_id}).location
              network = Network.find_or_initialize_by(address: '203.0.113.0', prefix: 24)
              network.assign_attributes(
                label: 'VPS user-data network',
                ip_version: 4,
                role: :private_access,
                managed: true,
                enabled: true,
                split_access: :no_access,
                split_prefix: 32,
                purpose: :vps,
                primary_location: location
              )
              network.save! if network.changed?

              link = LocationNetwork.find_or_initialize_by(location: location, network: network)
              link.assign_attributes(primary: true, priority: 10, autopick: true, userpick: true)
              link.save! if link.changed?

              # Four distinct VPSes across both cloud scripts retain their allocations.
              4.times do |i|
                address = '203.0.113.' + (10 + i).to_s
                next if IpAddress.find_by(ip_addr: address)

                IpAddress.register(
                  IPAddress.parse(address + '/32'),
                  network: network,
                  user: nil,
                  location: location,
                  prefix: 32,
                  size: 1
                )
              end

              resolver = DnsResolver.find_or_initialize_by(label: 'VPS user-data resolver', location: location)
              resolver.assign_attributes(addrs: '10.0.2.3', ip_version: 4, is_universal: false)
              resolver.save! if resolver.changed?
              puts JSON.dump(resolver.id)
            RUBY
          ''
        }end

        def user_data_payload(format, token)
          marker = "/root/user-data-#{token}"
          if format == 'cloudinit_config'
            return "#cloud-config\n" + {
              'write_files' => [
                { 'path' => '/root/user-data-effect', 'content' => "#{token}\n" },
                { 'path' => marker, 'content' => "#{token}\n" }
              ]
            }.to_yaml
          end

          value = format == 'script' ? "#{token}:$VPSADMIN_VPS_ID" : token
          <<~SCRIPT
            #!/bin/sh
            set -eu
            printf '%s\\n' "#{value}" > /root/user-data-effect
            printf '%s\\n' '#{token}' > #{marker}
          SCRIPT
        end

        def user_data_record(format, token, content: user_data_payload(format, token))
          create_vps_user_data(
            services,
            admin_user_id: admin_user_id,
            user_id: admin_user_id,
            label: token,
            format: format,
            content: content
          )
        end

        def create_with_user_data(data, token)
          _, output = services.vpsadminctl.succeeds(
            args: %w[vps new],
            opts: { block: false },
            parameters: {
              user: admin_user_id,
              node: node1_id,
              os_template: 1,
              hostname: token,
              cpu: 1,
              memory: 1024,
              swap: 0,
              diskspace: 10_240,
              start: true,
              ipv4: 0,
              ipv4_private: ${if selector == "script" then "0" else "1"},
              ipv6: 0,
              ${
                pkgs.lib.optionalString (selector != "script") "dns_resolver: @cloud_init_dns_resolver_id,\n    "
              }vps_user_data: data.fetch('id')
            }
          )
          @owned_vps = output.fetch('vps')
          response = { 'chain_id' => output.fetch('_meta').fetch('action_state_id') }
          create_handle = services.api_ruby_json(code: 'puts JSON.dump(Transactions::Vps::Create.t_type)')
          expect_primary_user_data_chain_done(
            response,
            token,
            handles: [create_handle, tx_types(services).fetch('vps_deploy_user_data'), tx_types(services).fetch('vps_start')]
          )
          @owned_vps
        end

        def expect_primary_user_data_chain_done(response, token, handles:)
          audit, rows = expect_chain_done(
            services,
            response,
            label: token,
            expected_handles: handles,
            timeout: 900
          )
          required_rows = rows.select { |row| handles.include?(row.fetch('handle')) }
          required_rows.each do |row|
            expect([row.fetch('done'), row.fetch('status')]).to eq([1, 1]), audit.inspect
          end
          required_ids = required_rows.map { |row| row.fetch('id') }
          failures = audit.fetch(:failure_details).select do |entry|
            required_ids.include?(entry.fetch('id')) && (
              entry.fetch('status') != 1 || !entry['error'].nil? ||
              failure_output_payloads(entry['output']).any? do |payload|
                payload['status'] == 'failed' || !payload['error'].nil?
              end
            )
          end
          expect(failures).to be_empty, audit.inspect
          [audit, rows]
        end

        ${
          pkgs.lib.optionalString (selector != "script") cloudInitDiagnostics
        }def expect_user_data_effect(vps, format, token, old_token: nil)
          id = vps.fetch('id')
          expected = format == 'script' ? "#{token}:#{id}\n" : "#{token}\n"
          wait_for_vps_on_node(services, vps_id: id, node_id: node1_id, running: true)
          ${
            pkgs.lib.optionalString (selector != "script") "cloud_init_snapshot_pending = true\n  "
          }wait_until_block_succeeds(name: "#{format} first-start effect #{token}") do
            ${
              pkgs.lib.optionalString (selector != "script") (
                builtins.replaceStrings [ "\n" ] [ "\n    " ] ''
                  if cloud_init_snapshot_pending
                    cloud_init_snapshot_pending = false
                    cloud_init_snapshot(vps, format, token, phase: 'running')
                  end
                ''
              )
            }_, content = vps_exec(node, vps_id: id, command: 'cat /root/user-data-effect')
            expect(content).to eq(expected)
            _, marker = vps_exec(node, vps_id: id, command: "cat /root/user-data-#{token}")
            expect(marker).to eq("#{token}\n")
            if old_token
              expect(content).not_to include(old_token)
              vps_exec(node, vps_id: id, command: "test ! -e /root/user-data-#{old_token}")
            end
            true
          end

          if format == 'script'
            wait_until_block_succeeds(name: "script cleanup for VPS #{id}") do
              vps_exec(
                node,
                vps_id: id,
                command: 'test ! -e /usr/local/vpsadmin-script && ' \
                         'test ! -e /etc/systemd/system/vpsadmin-script.service && ' \
                         'test ! -L /etc/systemd/system/multi-user.target.wants/vpsadmin-script.service'
              )
              true
            end
          else
            _, status = vps_exec(node, vps_id: id, command: 'cloud-init status --wait --long', timeout: 180)
            expect(status).to include('status: done')
            _, payload = vps_exec(node, vps_id: id, command: 'cat /var/lib/cloud/seed/nocloud/user-data')
            expect(payload).to eq(user_data_payload(format, token))
            _, metadata = vps_exec(node, vps_id: id, command: 'cat /var/lib/cloud/seed/nocloud/meta-data')
            expect(metadata).to eq("instance-id: #{id}\n")
            _, network = vps_exec(node, vps_id: id, command: 'cat /var/lib/cloud/seed/nocloud/network-config')
            expect(YAML.safe_load(network)).to eq('network' => { 'version' => 2, 'ethernets' => {} })
            _, disabled = vps_exec(node, vps_id: id, command: 'cat /etc/cloud/cloud.cfg.d/99-disable-network-config.cfg')
            expect(disabled).to eq("network: {config: disabled}\n")
            if format == 'cloudinit_script'
              _, mode = vps_exec(node, vps_id: id, command: 'stat -c %a /var/lib/cloud/seed/nocloud/user-data')
              expect(mode.strip).to eq('755')
            end
          end
        ${
          pkgs.lib.optionalString (selector != "script") ''
            rescue StandardError, RSpec::Expectations::ExpectationNotMetError
              cloud_init_snapshot(vps, format, token, phase: 'failure')
              raise
          ''
        }end

      '';
    exampleCleanup = ''
      before(:example) do
        @owned_vps = nil
      end

      after(:example) do
        if @owned_vps
          id = @owned_vps.fetch('id')
          services.vpsadminctl.succeeds(args: ['vps', 'stop', id.to_s])
          wait_for_vps_on_node(services, vps_id: id, node_id: node1_id, running: false)
        end
      end
    '';
    formatScript =
      selector:
      let
        format = builtins.replaceStrings [ "-" ] [ "_" ] selector;
      in
      {
        description = "Create and reinstall Debian with ${format} user data and verify first-start effects.";
        script =
          (bootstrap selector)
          + ''
            describe '${format} user data', order: :defined do
            ${exampleCleanup}

              it 'configures a new VPS on its first start' do
                token = '${selector}-create-' + SecureRandom.hex(6)
                data = user_data_record('${format}', token)
                vps = create_with_user_data(data, token)
                expect_user_data_effect(vps, '${format}', token)
              end

              it 'applies fresh user data on the first start after reinstall' do
                old_token = '${selector}-old-' + SecureRandom.hex(6)
                old_data = user_data_record('${format}', old_token)
                vps = create_with_user_data(old_data, old_token)
                expect_user_data_effect(vps, '${format}', old_token)

                token = '${selector}-reinstall-' + SecureRandom.hex(6)
                data = user_data_record('${format}', token)
                _, output = services.vpsadminctl.succeeds(
                  args: ['vps', 'reinstall', Integer(vps.fetch('id')).to_s],
                  opts: { block: false },
                  parameters: { vps_user_data: Integer(data.fetch('id')) }
                )
                response = { 'chain_id' => action_state_id(output) }
                expect_primary_user_data_chain_done(
                  response,
                  token,
                  handles: [
                    tx_types(services).fetch('vps_reinstall'),
                    tx_types(services).fetch('vps_deploy_user_data'),
                    tx_types(services).fetch('vps_start')
                  ]
                )
                expect_user_data_effect(vps, '${format}', token, old_token: old_token)
              end
            end
          ''
          + pkgs.lib.optionalString (selector == "script") ''
            describe 'standalone script staging' do
            ${exampleCleanup}

              it 'stages the wrapper and exact payload on an already running VPS' do
                @owned_vps = create_vps(
                  services,
                  admin_user_id: admin_user_id,
                  node_id: node1_id,
                  hostname: 'script-staging-' + SecureRandom.hex(6)
                )
                id = @owned_vps.fetch('id')
                wait_for_vps_on_node(services, vps_id: id, node_id: node1_id, running: true)
                token = 'script-staging-' + SecureRandom.hex(6)
                payload = user_data_payload('script', token)
                data = user_data_record('script', token, content: payload)
                response = vps_deploy_user_data(
                  services,
                  admin_user_id: admin_user_id,
                  vps_user_data_id: data.fetch('id'),
                  vps_id: id
                )
                audit, = expect_chain_done(
                  services,
                  response,
                  label: token,
                  expected_handles: [tx_types(services).fetch('vps_deploy_user_data')]
                )
                _, wrapper = vps_exec(node, vps_id: id, command: 'cat /usr/local/vpsadmin-script/wrapper.sh')
                _, script = vps_exec(node, vps_id: id, command: 'cat /usr/local/vpsadmin-script/user-script')
                expect(wrapper).to include('/usr/local/vpsadmin-script/user-script'), audit.inspect
                expect(script).to eq(payload), audit.inspect
                vps_exec(node, vps_id: id, command: "test ! -e /root/user-data-#{token}")
              end
            end
          '';
      };
  in
  {
    name = "vps-user-data";
    schedulingCost = 50;
    description = "Verify Debian script and cloud-init user data through create and reinstall.";
    tags = [
      "ci"
      "vpsadmin"
      "vps"
    ];
    machines = import ../../machines/cluster/1-node.nix args;
    testScriptJobs = 1;
    testScripts = pkgs.lib.genAttrs [ "script" "cloudinit-config" "cloudinit-script" ] formatScript;
  }
)
