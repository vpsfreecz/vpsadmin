#!/usr/bin/env ruby
# frozen_string_literal: true

require 'minitest/autorun'
require 'tmpdir'
require 'fileutils'
require 'open3'
require_relative '../tools/select_ci_tests'

class CiTestSelectionTest < Minitest::Test
  def selector
    @selector ||= CiTestSelector.new
  end

  def selected(*paths)
    selector.select(paths).to_h
  end

  def test_watchdog_scripts_and_runtime_keep_exact_recovery_coverage
    cases = %w[admin/nodectld-minimal-watchdog#recovery admin/nodectld-minimal-watchdog#watchdog]
    result = selected('tests/suite/admin/nodectld-minimal-watchdog.nix')
    assert_equal cases, result.fetch('required_ids')
    assert_empty result.fetch('unknown_paths')
    refute_includes selector.inventory.ids, 'admin/nodectld-minimal-watchdog'

    %w[amqp_watchdog.rb watchdog_policy.rb watchdog_db_probe.rb node_bunny.rb rpc_client.rb
       remote_commands/watchdog_status.rb remote_commands/watchdog_debug.rb].each do |source|
      result = selected("libnodectld/lib/nodectld/#{source}")
      assert_empty result.fetch('unknown_paths'), source
      assert_empty cases - result.fetch('required_ids'), source
    end
    assert_empty cases - selected('libnodectld/libnodectld.gemspec').fetch('required_ids')
  end

  def test_unified_watchdog_policy_keeps_both_real_backend_scripts
    result = selected('libnodectld/lib/nodectld/watchdog_policy.rb')
    cases = %w[admin/nodectld-minimal-watchdog#recovery admin/nodectld-minimal-watchdog#watchdog]
    assert_empty result.fetch('unknown_paths')
    assert_equal cases, result.fetch('required_ids') & cases
    assert_empty cases - result.fetch('required_by_layer').fetch('backend')
    assert_empty cases & result.fetch('deferred_ids')
    assert_includes result.fetch('matched_rules').map { |rule| rule.fetch('rule') }, 'node-control-runtime'
    cases.each do |id|
      assert_equal 'backend', selector.inventory.cases.fetch(id).fetch('layer')
    end
  end

  def test_global_configuration_and_catalog_keep_shared_consumers
    expected = (selector.inventory.core_ids + selector.inventory.ids_for_layers(%w[mock wire])).uniq.sort
    %w[api/models/sys_config.rb api/lib/vpsadmin/api/i18n/catalog.rb].each do |path|
      result = selected(path)
      assert_equal 'selected', result.fetch('mode')
      assert_empty result.fetch('unknown_paths')
      assert_equal expected, result.fetch('required_ids')
      assert_equal(['shared-environment'], result.fetch('matched_rules').map { |rule| rule.fetch('rule') })
    end
  end

  def test_oauth_appearance_source_test_keeps_its_browser_consumer
    result = selected('tools/oauth-appearance-test.cjs')
    assert_equal 'selected', result.fetch('mode')
    assert_empty result.fetch('unknown_paths')
    assert_equal ['webui#auth'], result.fetch('required_ids')
    assert_empty result.fetch('required_by_layer').fetch('backend')
    assert_empty result.fetch('required_by_layer').fetch('wire')
    assert_equal ['tools/oauth-appearance-extra-test.cjs'],
                 selected('tools/oauth-appearance-extra-test.cjs').fetch('unknown_paths')
  end

  def test_snapshot_removal_keeps_its_physical_case_and_private_browser_consumer
    physical = 'storage/dataset-snapshot-removal'
    assert_equal [physical], selected('tests/suite/storage/dataset-snapshot-removal.nix').fetch('required_ids')
    assert_equal [physical], selected('tests/suite/storage/dataset-snapshot-removal-common.nix').fetch('required_ids')
    assert_includes selected('tests/suite/storage/remote-common.nix').fetch('required_ids'), physical
    %w[api/lib/vpsadmin/api/operations/dataset/remove_snapshots.rb
       api/lib/vpsadmin/api/operations/dataset/snapshot_removal_manifest.rb
       api/lib/vpsadmin/api/operations/dataset/snapshot_removal_order.rb
       api/models/transaction_chains/dataset/remove_snapshots.rb
       api/models/transaction_chains/snapshot_in_pool/destroy.rb].each do |path|
      result = selected(path)
      assert_equal 'selected', result.fetch('mode'), path
      assert_includes result.fetch('required_ids'), physical
    end
    assert_equal ['webui#storage-backup-export'],
                 selected('webui/lib/dataset_snapshot_removal.lib.php').fetch('required_ids')
  end

  def test_http_fixture_files_require_their_local_check_without_native_cases
    %w[module.nix module_test.py nginx.py varnish.vtc check.nix].each do |name|
      result = selected("tests/oauth-client-log-protection/#{name}")
      assert_equal 'skip', result.fetch('mode'), name
      assert_equal ['http-log-protection'], result.fetch('local_checks'), name
      assert_empty result.fetch('required_ids'), name
      assert_empty result.fetch('unknown_paths'), name
    end
    result = selected('tests/oauth-client-log-protection/unmapped.py')
    assert_equal 'error', result.fetch('mode')
    assert_equal ['tests/oauth-client-log-protection/unmapped.py'], result.fetch('unknown_paths')
  end

  def test_http_module_owners_keep_their_existing_native_consumers
    expected = selected('nixos/modules/vpsadmin/main.nix').fetch('required_ids')
    %w[flake.nix flake.lock nixos/modules/module-list.nix nixos/modules/nixos-modules.nix
       nixos/modules/vpsadmin/frontend.nix nixos/modules/vpsadmin/nginx-privacy.nix
       nixos/modules/vpsadmin/nixos.nix
       nixos/modules/vpsadmin/webui.nix nixos/modules/vpsadmin/haproxy.nix
       nixos/modules/vpsadmin/varnish.nix nixos/modules/vpsadmin/vinyl-cache.nix].each do |path|
      result = selected(path)
      assert_equal expected, result.fetch('required_ids'), path
      assert_includes result.fetch('local_checks'), 'http-log-protection', path
    end
  end

  def test_http_fixture_mixed_changes_preserve_native_union_and_deferred_cases
    paths = %w[docs/http-log-protection.md nixos/modules/vpsadmin/vinyl-cache.nix
               tests/configs/nixos/vpsadmin-services.nix tests/suite/services-up.nix]
    expected = selected(*paths)
    result = selected(*paths, 'tests/oauth-client-log-protection/module.nix',
                      'tests/oauth-client-log-protection/module_test.py',
                      'tests/oauth-client-log-protection/varnish.vtc')
    assert_equal 'selected', result.fetch('mode')
    assert_equal expected.fetch('required_ids'), result.fetch('required_ids')
    assert_equal expected.fetch('deferred_ids'), result.fetch('deferred_ids')
    assert_includes result.fetch('required_ids'), 'webui#theme'
    assert_equal({ 'backend' => 4, 'mock' => 20, 'wire' => 1 },
                 result.fetch('required_by_layer').transform_values(&:length))
    assert_equal %w[http-log-protection inventory], result.fetch('local_checks')
    assert_empty result.fetch('unknown_paths')
    assert_equal 2, result.fetch('policy_version')
  end

  def test_supported_services_context_keeps_automatic_runtime_coverage
    paths = %w[flake.nix nixos/modules/vpsadmin/vinyl-cache.nix
               tests/configs/nixos/vpsadmin-services.nix tests/suite/services-up.nix]
    paths.each do |path|
      result = selected(path)
      assert_equal 1, result.fetch('required_ids').count('services-up'), path
      refute_includes result.fetch('deferred_ids'), 'services-up', path
    end

    result = selected(*paths, 'api/lib/vpsadmin/api/operations/dataset/snapshot_removal_manifest.rb')
    assert_includes result.fetch('local_checks'), 'http-log-protection'
    assert_includes result.fetch('required_ids'), 'storage/dataset-snapshot-removal'
    assert_equal 1, result.fetch('required_ids').count('services-up')
    refute_includes result.fetch('deferred_ids'), 'services-up'
    assert_equal 2, result.fetch('policy_version')
  end

  def test_private_helper_selects_its_only_consumer
    result = selected('tests/playwright/webui/lib/pages/security-advisory.cjs')
    assert_equal ['webui#security-advisories'], result.fetch('required_ids')
    assert_equal 'tag=ci-case-webui..security-advisories', result.fetch('filter')
  end

  def test_shared_auth_helper_keeps_all_browser_consumers
    assert_equal selector.inventory.ids_for_layers(['mock']),
                 selected('tests/playwright/webui/lib/pages/auth.cjs').fetch('required_ids')
  end

  def test_browser_spec_does_not_select_backend_domain
    assert_equal ['webui#auth'], selected('tests/playwright/webui/specs/auth.spec.cjs').fetch('required_ids')
  end

  def test_theme_spec_and_scenario_select_only_the_focused_browser_script
    %w[specs/theme.spec.cjs lib/mock/scenarios/theme.cjs].each do |relative|
      result = selected("tests/playwright/webui/#{relative}")
      assert_equal ['webui#theme'], result.fetch('required_ids')
      assert_equal 'tag=ci-case-webui..theme', result.fetch('filter')
      assert_empty result.fetch('required_by_layer').fetch('backend')
    end
    assert_equal selector.inventory.ids_for_layers(['mock']),
                 selected('webui/public/js/theme.js', 'webui/public/template/css/theme.css').fetch('required_ids')
  end

  def test_php_login_changes_keep_auth_theme_and_wire_consumers
    %w[webui/pages/page_login.php webui/lib/login.lib.php].each do |path|
      result = selected(path)
      assert_includes result.fetch('required_ids'), 'webui#auth'
      assert_includes result.fetch('required_ids'), 'webui#theme'
      assert_includes result.fetch('required_ids'), 'webui-protocol'
    end
  end

  def test_shared_mock_fixture_and_private_scenario_keep_their_actual_layers
    assert_equal ['webui#security-advisories'],
                 selected('tests/playwright/webui/lib/mock/scenarios/security-advisories.cjs').fetch('required_ids')
    result = selected('tests/configs/nixos/webui-mock.nix')
    assert_equal selector.inventory.ids_for_layers(['mock']), result.fetch('required_ids')
    assert_empty result.fetch('required_by_layer').fetch('backend')
    assert_equal ['webui-protocol'], selected('tests/php/webui-protocol.php').fetch('required_ids')
    assert_equal selector.inventory.ids_for_layers(['mock']),
                 selected('tests/playwright/webui/lib/mock-journey.cjs').fetch('required_ids')
    result = selected('tests/php/webui-metadata.php')
    assert_equal selector.inventory.ids_for_layers(['mock']), result.fetch('required_ids')
    assert_equal ['mock-component'], result.fetch('local_checks')
  end

  def test_generated_php_package_selects_its_mock_wire_and_serving_consumers
    result = selected('webui/php-packages.nix')
    expected = (selector.inventory.ids_for_layers(%w[mock wire]) + ['services-up']).sort
    assert_equal 'selected', result.fetch('mode')
    assert_equal expected, result.fetch('required_ids')
    assert_equal ['services-up'], result.fetch('required_by_layer').fetch('backend')
    assert_equal ['webui-protocol'], result.fetch('required_by_layer').fetch('wire')
    rules = result.fetch('matched_rules').map { |rule| rule.fetch('rule') }
    assert_equal ['ui-php-package'], rules
    assert_empty result.fetch('unknown_paths')
    assert_empty result.fetch('local_checks')
    assert_equal 2, result.fetch('policy_version')
  end

  def test_generated_php_package_keeps_mixed_union_without_covering_undeclared_siblings
    expected = (selector.inventory.ids_for_layers(%w[mock wire]) + ['services-up']).sort
    result = selected('webui/php-packages.nix', 'tests/playwright/webui/specs/vps-admin-core.spec.cjs')
    assert_equal expected, result.fetch('required_ids')
    assert_empty result.fetch('unknown_paths')

    path = 'webui/php-packages-extra.nix'
    result = selected(path)
    assert_equal 'error', result.fetch('mode')
    assert_equal [path], result.fetch('unknown_paths')
    assert_empty result.fetch('required_ids')
  end

  def test_ruby_consumer_update_keeps_download_scope_and_isolated_exporter
    client = 'client/vpsadmin-client.gemspec'
    exporter = %w[tools/api-schema-export/Gemfile tools/api-schema-export/cli.rb tools/api-schema-export/runner.rb]
    result = selected(client)
    assert_equal 'selected', result.fetch('mode')
    assert_equal selected('client/lib/vpsadmin/client.rb').fetch('required_ids'), result.fetch('required_ids')
    assert_includes result.fetch('required_ids'), 'client/snapshot-download'
    assert_equal 'skip', selected(*exporter).fetch('mode')

    runtime = [client, 'packages/api/Gemfile.lock']
    mixed = selected(*runtime, *exporter)
    assert_equal selected(*runtime).fetch('required_ids'), mixed.fetch('required_ids')
    assert_empty mixed.fetch('unknown_paths')
    assert_includes mixed.fetch('required_ids'), 'services-up'

    sibling = 'tools/api-schema-export/other.rb'
    invalid = selected(*runtime, *exporter, sibling)
    assert_equal 'error', invalid.fetch('mode')
    assert_equal [sibling], invalid.fetch('unknown_paths')
  end

  def test_final_private_scenarios_select_exact_scripts
    %w[users-self-service users-admin vps-user-core vps-user-ops vps-admin-core
       vps-admin-ops incident-escalation misc-pages admin-cluster].each do |name|
      assert_equal ["webui##{name}"],
                   selected("tests/playwright/webui/lib/mock/scenarios/#{name}.cjs").fetch('required_ids')
    end
    assert_equal ['webui#networking-dns'],
                 selected('tests/playwright/webui/lib/mock/scenarios/networking-dns.cjs').fetch('required_ids')
    assert_equal ['webui#storage-backup-export'],
                 selected('tests/playwright/webui/lib/mock/scenarios/storage.cjs').fetch('required_ids')
  end

  def test_final_shared_scenario_helpers_keep_all_actual_consumers
    {
      'vps-lifecycle' => %w[vps-admin-core vps-admin-ops vps-lifecycle vps-user-core vps-user-ops],
      'support-pages' => %w[admin-cluster incident-escalation misc-pages security-advisories support-pages],
      'navigation-readonly' => %w[admin-cluster incident-escalation misc-pages navigation-readonly
                                  security-advisories support-pages theme transactions]
    }.each do |name, consumers|
      assert_equal consumers.map { |consumer| "webui##{consumer}" },
                   selected("tests/playwright/webui/lib/mock/scenarios/#{name}.cjs").fetch('required_ids')
    end
  end

  def test_final_mock_units_and_transport_helpers_keep_shared_mock_scope
    %w[lib/mock-session.test.cjs lib/mock-auth.test.cjs lib/mock-php.cjs
       lib/mock/accounts.cjs lib/mock/http.cjs lib/mock/session.cjs].each do |relative|
      result = selected("tests/playwright/webui/#{relative}")
      assert_equal selector.inventory.ids_for_layers(['mock']), result.fetch('required_ids')
      assert_includes result.fetch('local_checks'), 'mock-component'
    end
    result = selected('tests/php/webui-fixture.php')
    assert_equal selector.inventory.ids_for_layers(['mock']), result.fetch('required_ids')
    assert_includes result.fetch('local_checks'), 'mock-component'
    assert_equal ['webui-protocol'], selected('tests/php/webui-protocol-refresh.php').fetch('required_ids')
  end

  def test_prepared_suite_producer_inputs_select_all_mock_consumers_without_wire
    %w[tests/webui-prepared-suite.nix tests/playwright/webui/prepare_fixtures.rb
       tests/playwright/webui/capture_metadata.rb tests/playwright/webui/lib/project-metadata.cjs
       tests/playwright/webui/lib/mock/metadata.cjs tests/playwright/webui/render_auth.rb
       tests/playwright/webui/render_recovery.rb tests/playwright/webui/render_webauthn.rb].each do |path|
      result = selected(path)
      assert_equal selector.inventory.ids_for_layers(['mock']), result.fetch('required_ids'), path
      assert_includes result.fetch('local_checks'), 'mock-component', path
      assert_equal 2, result.fetch('policy_version')
    end
  end

  def test_preparation_spec_bootstrap_selects_mocks_but_resource_examples_remain_component_only
    %w[spec_helper.rb support/spec_seed.rb support/auth_helpers.rb support/app_helper.rb].each do |relative|
      result = selected("api/spec/#{relative}")
      assert_equal selector.inventory.ids_for_layers(['mock']), result.fetch('required_ids'), relative
      assert_equal %w[mock-component], result.fetch('local_checks'), relative
    end
    result = selected('api/spec/api/resources/user_write_spec.rb')
    assert_empty result.fetch('required_ids')
    assert_equal [], result.fetch('local_checks')
  end

  def test_rendered_fixture_consumers_do_not_add_unrelated_wire_or_browser_cases
    %w[lib/mock/auth-views/oauth-credentials.en.html lib/mock/metadata/admin.cs.json
       lib/mock/metadata/system-config.user.en.json lib/mock/metadata/provenance.json].each do |relative|
      assert_equal selector.inventory.ids_for_layers(['mock']),
                   selected("tests/playwright/webui/#{relative}").fetch('required_ids')
    end
    %w[lib/mock/auth-views/recovery-password.cs.html
       lib/mock/auth-views/oauth-invalid.en.html].each do |relative|
      assert_equal ['webui#auth'], selected("tests/playwright/webui/#{relative}").fetch('required_ids')
    end
    %w[lib/mock/auth-views/webauthn-register.en.html].each do |relative|
      assert_equal ['webui#users-self-service'], selected("tests/playwright/webui/#{relative}").fetch('required_ids')
    end
    %w[render_console.rb lib/mock/console.cjs].each do |relative|
      assert_equal %w[webui#misc-pages webui#vps-user-core webui#vps-user-ops],
                   selected("tests/playwright/webui/#{relative}").fetch('required_ids')
    end
    result = selected('console_router/views/console.erb')
    assert_equal %w[webui#misc-pages webui#vps-user-core webui#vps-user-ops], result.fetch('required_by_layer').fetch('mock')
    assert_includes result.fetch('required_by_layer').fetch('backend'), 'console-router'
  end

  def test_removed_capture_paths_preserve_cumulative_deletion_and_mixed_change_obligations
    removed = 'tests/playwright/webui/lib/mock/auth-views/recovery-provenance.json'
    result = selected(removed, 'tests/suite/dns/server-zone-lifecycle.nix')
    assert_equal %w[dns/server-zone-lifecycle webui#auth], result.fetch('required_ids')
    assert_includes result.fetch('local_checks'), 'mock-component'
    assert_empty result.fetch('unknown_paths')

    result = selected('tests/playwright/webui/lib/mock/auth-views/webauthn-provenance.json',
                      'tests/webui-prepared-suite.nix')
    assert_equal selector.inventory.ids_for_layers(['mock']), result.fetch('required_ids')
    assert_equal ['mock-component'], result.fetch('local_checks')
    assert_empty result.fetch('unknown_paths')
  end

  def test_backend_private_and_shared_helpers_select_their_actual_consumers
    {
      'admin' => %w[admin/cluster-resource-package-assignment admin/dataset-plan-lifecycle
                    admin/environment-defaults-propagation admin/location-network-primary-switch
                    admin/nodectl-read-and-queue-control admin/nodectl-refresh-and-runtime-state
                    admin/remote-mount-state admin/scheduler-socket-control],
      'alerts' => %w[alerts/incident-escalation alerts/incident-report-process
                     alerts/lifetime-and-daily-report alerts/oom-report-notify-and-prune],
      'cluster' => %w[cluster/1-node cluster/2-node],
      'network' => %w[admin/nodectld-minimal-watchdog#recovery admin/nodectld-minimal-watchdog#watchdog
                      dns/secondary-transfer-errors
                      dns/server-zone-lifecycle dns/zone-transfer-config network/export-enable-disable-hosts
                      network/export-lifecycle network/network-interface-lifecycle
                      network/network-interface-routes-and-host-ips network/network-interface-shaper-and-rename
                      tasks/auth-session-housekeeping tasks/dataset-expansion-enforce-and-resolve
                      tasks/dns-reverse-record-check tasks/prometheus-export],
      'supervisor' => %w[alerts/incident-escalation supervisor/runtime-ingestion],
      'tasks' => %w[dns/secondary-transfer-errors tasks/auth-session-housekeeping
                    tasks/dataset-expansion-enforce-and-resolve tasks/dns-reverse-record-check tasks/prometheus-export],
      'user' => %w[alerts/incident-escalation alerts/incident-report-process alerts/lifetime-and-daily-report
                   alerts/oom-report-notify-and-prune user/create-with-initial-vps user/hard-delete-cascade
                   user/soft-delete-revive-auth user/suspend-resume-cascade user/user-namespace-lifecycle]
    }.each do |name, consumers|
      result = selected("tests/suite/#{name}/common.nix")
      assert_equal consumers, result.fetch('required_ids'), name
      assert_equal ['inventory'], result.fetch('local_checks'), name
      assert_empty result.fetch('required_ids') & selector.inventory.core_ids, name
    end
  end

  def test_remote_common_includes_transitive_cross_family_consumers_without_unrelated_core
    result = selected('tests/suite/storage/remote-common.nix')
    %w[admin/location-network-primary-switch admin/nodectld-minimal-watchdog#recovery
       admin/nodectld-minimal-watchdog#watchdog alerts/incident-escalation
       client/snapshot-download cluster/node-evacuate-concurrency dns/secondary-transfer-errors
       download-mounter network/export-lifecycle pool/create storage/dataset-migrate-with-exports
       storage/complex-rotation-order-pending supervisor/runtime-ingestion tasks/prometheus-export
       user/soft-delete-revive-auth vps/migrate-interrupted-rsync].each do |id|
      assert_includes result.fetch('required_ids'), id
    end
    %w[services-up tx/invalid-signature storage/backup-full-incremental storage/rollback-from-backup
       cluster/1-node cluster/2-node node/register console-router vps/create].each do |id|
      refute_includes result.fetch('required_ids'), id
    end
    assert_empty result.fetch('required_by_layer').fetch('mock')
    assert_empty result.fetch('required_by_layer').fetch('wire')
  end

  def test_helper_only_scope_does_not_suppress_independent_shared_input_obligations
    path = 'tests/suite/admin/common.nix'
    expected = (selected(path).fetch('required_ids') + selected('flake.lock').fetch('required_ids')).uniq.sort
    result = selected(path, 'flake.lock')
    assert_equal expected, result.fetch('required_ids')
    assert_equal selector.inventory.core_ids, result.fetch('required_ids') & selector.inventory.core_ids
  end

  def test_task_leaves_select_the_existing_executing_cases
    {
      'authentication' => ['tasks/auth-session-housekeeping'],
      'user_session' => ['tasks/auth-session-housekeeping'],
      'dns' => %w[dns/secondary-transfer-errors tasks/dns-reverse-record-check],
      'prometheus' => ['tasks/prometheus-export']
    }.each do |name, consumers|
      result = selected("api/lib/vpsadmin/api/tasks/#{name}.rb")
      assert_equal consumers, result.fetch('required_ids'), name
      assert_equal [], result.fetch('local_checks'), name
    end
    assert_equal selector.inventory.core_ids,
                 selected('api/lib/vpsadmin/api/tasks/vpsadmin.rake').fetch('required_ids')
    assert_equal %w[tasks/auth-session-housekeeping vps/migrate],
                 selected('api/lib/vpsadmin/api/tasks/authentication.rb', 'tests/suite/vps/migrate.nix').fetch('required_ids')
  end

  def test_unmapped_task_and_backend_helper_paths_fail_actionably
    %w[api/lib/vpsadmin/api/tasks/new_leaf.rb api/lib/vpsadmin/api/tasks/dns_reverse_record.rb
       api/lib/vpsadmin/api/tasks/prometheus_export.rb tests/suite/admin/new-helper.nix
       tests/suite/storage/new-common.nix].each do |path|
      result = selected(path)
      assert_equal 'error', result.fetch('mode'), path
      assert_equal [path], result.fetch('unknown_paths')
      assert_empty result.fetch('required_ids')
      assert_match(/explicit qualification rule/, result.fetch('reason'))
    end
  end

  def test_auth_view_sources_require_existing_component_check_with_current_consumers
    %w[authentication/oauth2_config.rb authentication/oauth2_authorize.erb
       authentication/password_recovery.rb authentication/password_recovery.erb
       authentication/webauthn_register.rb authentication/webauthn_register.erb
       locales/en.yml locales/cs.yml].each do |path|
      result = selected("api/lib/vpsadmin/api/#{path}")
      assert_includes result.fetch('local_checks'), 'mock-component', path
    end
    {
      'render_auth.rb' => selector.inventory.ids_for_layers(['mock']),
      'render_recovery.rb' => selector.inventory.ids_for_layers(['mock']),
      'render_webauthn.rb' => selector.inventory.ids_for_layers(['mock']),
      'lib/mock/auth-views/recovery-provenance.json' => ['webui#auth'],
      'lib/mock/auth-views/webauthn-register.en.html' => ['webui#users-self-service']
    }.each do |path, consumers|
      result = selected("tests/playwright/webui/#{path}")
      assert_equal consumers, result.fetch('required_ids'), path
      assert_includes result.fetch('local_checks'), 'mock-component', path
    end
  end

  def test_completed_source_inventory_equals_single_membership_authority
    assert_equal selector.inventory.ids, selector.inventory.check_source!.keys.sort
  end

  def test_scenario_edit_is_exact_even_when_plain_name_is_a_family_tag
    result = selected('tests/suite/vps/migrate.nix')
    assert_equal ['vps/migrate'], result.fetch('required_ids')
    assert_equal 'tag=ci-case-vps.migrate', result.fetch('filter')
  end

  def test_mixed_changes_union_consumers_once_and_preserve_context
    result = selector.select(['tests/suite/dns/server-zone-lifecycle.nix',
                              './tests/playwright/webui/lib/pages/security-advisory.cjs',
                              'tests/suite/dns/server-zone-lifecycle.nix'], base: 'old', head: 'new').to_h
    assert_equal ['dns/server-zone-lifecycle', 'webui#security-advisories'], result.fetch('required_ids')
    assert_equal 'old', result.fetch('base')
    assert_equal 'new', result.fetch('head')
    assert_equal ['dns/server-zone-lifecycle'], result.fetch('required_by_layer').fetch('backend')
  end

  def test_dns_leaf_keeps_runtime_and_transfer_guarantees_without_storage_vps
    ids = selected('libnodectld/lib/nodectld/commands/dns_server_zone/update_records.rb').fetch('required_ids')
    assert_equal ['dns/secondary-transfer-errors', 'dns/server-zone-lifecycle',
                  'dns/zone-transfer-config', 'tasks/dns-reverse-record-check'], ids
  end

  def test_api_field_contract_selects_consuming_mocks_and_real_wire_boundary
    result = selected('api/lib/vpsadmin/api/resources/dns_zone.rb')
    assert_equal ['webui#networking-dns'], result.fetch('required_by_layer').fetch('mock')
    assert_equal ['webui-protocol'], result.fetch('required_by_layer').fetch('wire')
    assert_includes result.fetch('required_ids'), 'dns/server-zone-lifecycle'
  end

  def test_migration_keeps_direct_callers_and_modes_without_unrelated_history
    ids = selected('api/models/transaction_chains/vps/migrate/os_to_os.rb').fetch('required_ids')
    %w[vps/migrate-with-data-check vps/migrate-with-descendants vps/migrate-no-start
       vps/migrate-skip-start vps/swap-across-locations
       cluster/node-evacuate-basic cluster/node-evacuate-concurrency].each { |id| assert_includes ids, id }
    refute_includes ids, 'storage/complex-destroy-order'
    refute_includes ids, 'vps/clone-remote'
  end

  def test_backup_has_restore_and_shared_history_consumers
    ids = selected('api/models/transaction_chains/dataset/backup.rb').fetch('required_ids')
    assert_includes ids, 'storage/backup-full-incremental-remote'
    assert_includes ids, 'storage/rollback-from-remote-backup'
    assert_includes ids, 'storage/history-divergence-new-tree'
    refute_includes ids, 'vps/clone-remote'
  end

  def test_shared_input_has_declared_core_mock_wire_and_weekly_residual
    result = selected('flake.lock')
    assert_equal 'selected', result.fetch('mode')
    assert_equal selector.inventory.core_ids, result.fetch('required_ids') & selector.inventory.core_ids
    assert_equal selector.inventory.ids_for_layers(['mock']), result.fetch('required_by_layer').fetch('mock')
    assert_equal ['webui-protocol'], result.fetch('required_by_layer').fetch('wire')
    refute_empty result.fetch('deferred_ids')
    assert_equal selector.inventory.ids, (result.fetch('required_ids') + result.fetch('deferred_ids')).sort
  end

  def test_unknown_runtime_and_new_helper_fail_qualification
    %w[api/lib/vpsadmin/api/new_shared_runtime.rb tests/playwright/webui/lib/pages/new-helper.cjs
       tests/playwright/webui/mock-bootstrap.cjs tests/playwright/webui/playwright.bootstrap.config.cjs
       tests/playwright/webui/lib/mock/scenarios/bootstrap.cjs tests/playwright/webui/lib/mock-test.cjs
       tests/playwright/webui/new-generator.rb tests/new-prepared-suite.nix].each do |path|
      result = selected(path)
      assert_equal 'error', result.fetch('mode')
      assert_equal [path], result.fetch('unknown_paths')
      assert_empty result.fetch('filter')
    end
  end

  def test_unknown_does_not_hide_known_mixed_work_or_go_green
    result = selected('tests/suite/dns/server-zone-lifecycle.nix', 'unknown-runtime.rb')
    assert_equal 'error', result.fetch('mode')
    assert_equal ['dns/server-zone-lifecycle'], result.fetch('required_ids')
  end

  def test_both_names_of_renames_are_qualified
    result = selected('webui/pages/page_login.php', 'webui/pages/page_new_login.php')
    assert_equal 'error', result.fetch('mode')
    assert_equal ['webui/pages/page_new_login.php'], result.fetch('unknown_paths')
    assert_includes result.fetch('required_ids'), 'webui#auth'
  end

  def test_deleted_unmapped_scenario_requires_explicit_disposition
    assert_equal 'error', selected('tests/suite/dns/retired-unmapped.nix').fetch('mode')
  end

  def test_weekly_and_full_are_the_complete_inventory_including_former_nonci
    %w[weekly full].each do |mode|
      result = selector.select([], mode:).to_h
      assert_equal selector.inventory.ids, result.fetch('required_ids')
      assert_empty result.fetch('deferred_ids')
      assert_equal %w[http-log-protection inventory mock-component selector workflow], result.fetch('local_checks')
      %w[storage/dataset-migrate-with-exports vps/migrate-with-descendants vps/migrate-interrupted-rsync].each do |id|
        assert_includes result.fetch('required_ids'), id
      end
    end
  end

  def test_documentation_and_component_specs_skip_integration_only
    assert_equal 'skip', selected('tests/README.md').fetch('mode')
    result = selected('api/spec/api/resources/user_write_spec.rb')
    assert_equal 'skip', result.fetch('mode')
    assert_equal [], result.fetch('local_checks')
    assert_empty result.fetch('required_ids')
  end

  def test_invalid_paths_cannot_escape_inventory_or_github_output
    ['/etc/passwd', '../outside', "webui/file\nmode=full"].each do |path|
      assert_raises(CiInventory::Error) { selector.select([path]) }
    end
  end

  def test_standalone_component_paths_skip_without_hiding_unknown_or_mixed_runtime
    %w[client/spec/client_spec.rb console_router/spec/session_spec.rb
       download_mounter/spec/mounter_spec.rb libnodectld/spec/command_spec.rb
       webui/tests/helperTest.php webui/phpunit.xml.dist .rubocop.yml
       .github/workflows/client-specs.yml AGENTS.md].each do |path|
      result = selected(path)
      assert_equal 'skip', result.fetch('mode'), path
      assert_empty result.fetch('local_checks'), path
      assert_empty result.fetch('required_ids'), path
    end
    assert_equal 'error', selected('libnodectld/new-unmapped-runtime.rb').fetch('mode')
    assert_equal selected('flake.lock').fetch('required_ids'),
                 selected('api/spec/api/resources/user_write_spec.rb', 'flake.lock').fetch('required_ids')
    assert_equal selected('flake.lock').fetch('required_ids'), selected('.ruby-version').fetch('required_ids')
    assert_equal ['mock-component'], selected('api/spec/support/db_setup.rb').fetch('local_checks')
    assert_equal %w[inventory selector workflow], selected('.github/workflows/ci.yml').fetch('local_checks')
  end

  def test_public_key_user_data_successors_cover_deletion_helpers_and_runtime_unions
    successors = %w[vps/public-key vps/user-data#cloudinit-config vps/user-data#cloudinit-script vps/user-data#script]
    assert_equal successors, selected('tests/suite/vps/deploy-public-key-and-user-data.nix').fetch('required_ids')
    assert_equal ['vps/public-key'], selected('tests/suite/vps/public-key.nix').fetch('required_ids')
    assert_equal successors.drop(1), selected('tests/suite/vps/user-data.nix').fetch('required_ids')
    assert_empty selector.inventory.ids & ['vps/deploy-public-key-and-user-data']
    helpers = selected('tests/suite/storage/remote-common.nix').fetch('required_ids')
    assert_empty successors - helpers
    %w[vps-credentials vps-create vps-reinstall].each do |operation|
      assert_empty successors.drop(1) - selector.inventory.ids_for_operations([operation])
    end
    assert_includes selector.inventory.ids_for_operations(['vps-reinstall']), 'vps/reinstall-with-user-data-and-keys'
    %w[tests/ruby-source-gem-isolation-check.nix tests/ruby-source-gem-isolation/evaluate.nix].each do |path|
      assert_equal %w[admin/nodectld-minimal-watchdog#recovery admin/nodectld-minimal-watchdog#watchdog],
                   selected(path).fetch('required_ids')
    end
  end

  def test_unknown_local_check_cannot_be_configured
    Dir.mktmpdir do |directory|
      config = YAML.safe_load_file(CiTestSelector.default_config_path)
      config['check_paths']['api-specs'] = ['api/**']
      path = File.join(directory, 'selection.yml')
      File.write(path, YAML.dump(config))
      assert_match(/unknown local checks/, assert_raises(CiInventory::Error) do
        CiTestSelector.new(config_path: path, inventory: selector.inventory)
      end.message)
    end
  end

  def test_p4_concrete_runtime_entries_retain_the_existing_guarantee_groups
    {
      'api/models/cluster.rb' => 'webui#jumpto',
      'api/models/transaction_chains/vps/restart.rb' => 'vps/start-stop-restart-boot',
      'api/models/transaction_chains/vps/swap.rb' => 'vps/swap-across-locations',
      'api/models/transaction_chains/vps/expand_dataset_again.rb' => 'vps/expand-and-shrink-dataset',
      'api/models/transaction_chains/vps/set_resources.rb' => 'vps/update-resources-and-features',
      'api/models/transaction_chains/vps/destroy.rb' => 'vps/hard-delete-basic',
      'api/lib/vpsadmin/api/operations/vps/create.rb' => 'vps/create',
      'api/lib/vpsadmin/api/operations/vps/passwd.rb' => 'vps/passwd'
    }.each do |path, expected|
      result = selected(path)
      assert_equal 'selected', result.fetch('mode'), path
      assert_includes result.fetch('required_ids'), expected, path
    end
  end

  def test_dataset_auto_expansion_selects_expansion_and_supervisor_backend_cases
    expected = %w[supervisor/runtime-ingestion tasks/dataset-expansion-enforce-and-resolve vps/expand-and-shrink-dataset]
    %w[dataset_expander storage_status].each do |name|
      result = selected("libnodectld/lib/nodectld/#{name}.rb")
      assert_empty result.fetch('unknown_paths'), name
      assert_equal expected, result.fetch('required_ids'), name
      assert_equal expected, result.fetch('required_by_layer').fetch('backend'), name
    end
  end

  def test_policy_identity_is_not_an_execution_duration_gate
    result = selected('tests/suite/dns/server-zone-lifecycle.nix')
    assert_equal 2, result.fetch('policy_version')
    assert_match(/\A[0-9a-f]{64}\z/, result.fetch('policy_digest'))
    refute(result.keys.any? { |key| key.match?(/duration|budget|deadline/) })
  end

  def test_exact_case_tags_are_unique_and_disjoint_from_operation_tags
    tags = selector.inventory.ids.map { |id| selector.inventory.exact_tag(id) }
    assert_equal tags.length, tags.uniq.length
    assert(tags.all? { |tag| tag.start_with?('ci-case-') })
    refute_includes tags, 'ci-op-vps-migrate'
  end

  def test_inventory_guard_detects_new_missing_stale_and_duplicate_declarations
    with_source_fixture do |root, inventory|
      assert_equal ['one'], inventory.check_source!.keys
      File.write(File.join(root, 'tests/all-tests.nix'), "testLib.makeTests [\n  \"one\"\n  \"one\"\n]\n")
      assert_match(/duplicate source/, assert_raises(CiInventory::Error) { inventory.check_source! }.message)
      File.write(File.join(root, 'tests/all-tests.nix'), "testLib.makeTests [\n  \"two\"\n]\n")
      File.rename(File.join(root, 'tests/suite/one.nix'), File.join(root, 'tests/suite/two.nix'))
      error = assert_raises(CiInventory::Error) { inventory.check_source! }
      assert_match(/unclassified source cases: two/, error.message)
      assert_match(/stale inventory cases: one/, error.message)
    end
  end

  def test_unregistered_standalone_test_is_not_invisible_to_inventory_guard
    with_source_fixture do |root, inventory|
      File.write(File.join(root, 'tests/suite/two.nix'), "import ../make-test.nix (\n    name = \"two\";\n    testScript = \"\";\n)")
      assert_match(/unregistered source parents: two/, assert_raises(CiInventory::Error) { inventory.check_source! }.message)
    end
  end

  def test_literal_wrapper_and_explicit_mapped_scripts_keep_public_case_identity
    with_source_fixture do |root, inventory|
      File.write(File.join(root, 'tests/suite/one.nix'), "import ./one-implementation.nix\n")
      File.write(File.join(root, 'tests/suite/one-implementation.nix'), <<~NIX)
        import ../make-test.nix (
            scripts = {
              auth = [ "auth" ];
              network = [ "network" "dns" ];
            };
            name = "one";
            testScripts = builtins.mapAttrs (name: specs: {
              script = run name specs;
            }) scripts;
        )
      NIX
      data = JSON.parse(File.read(inventory.path))
      entry = data.fetch('cases').delete('one')
      data['cases'] = { 'one#auth' => entry, 'one#network' => entry }
      File.write(inventory.path, JSON.generate(data))
      discovered = CiInventory.new(root:).check_source!
      assert_equal({ 'one#auth' => 'one', 'one#network' => 'one' }, discovered)
    end
  end

  def test_literal_genattrs_discovers_every_script_and_refuses_unparsed_lists
    with_source_fixture do |root, inventory|
      data = JSON.parse(File.read(inventory.path))
      entry = data.fetch('cases').delete('one')
      data['cases'] = { 'one#first' => entry, 'one#second' => entry }
      File.write(inventory.path, JSON.generate(data))
      source = lambda do |declaration|
        File.write(File.join(root, 'tests/suite/one.nix'), <<~NIX)
          import ../make-test.nix (
              name = "one";
              testScripts = #{declaration};
          )
        NIX
      end
      source.call('pkgs.lib.genAttrs [ "first" "second" ] formatScript')
      assert_equal({ 'one#first' => 'one', 'one#second' => 'one' }, CiInventory.new(root:).check_source!)
      ['[ ]', '[ "first" "first" ]', '[ "first" variable ]', '[ "first" "${dynamic}" ]',
       '[ "first" ] ++ names', 'names'].each do |list|
        source.call("pkgs.lib.genAttrs #{list} formatScript")
        assert_raises(CiInventory::Error, list) { CiInventory.new(root:).check_source! }
      end
      source.call('pkgs.lib.genAttrs [ "first" "third" ] formatScript')
      assert_match(/unclassified source cases/, assert_raises(CiInventory::Error) { CiInventory.new(root:).check_source! }.message)
    end
  end

  def test_inventory_rejects_ambiguous_identity_and_missing_classification
    with_source_fixture do |_root, inventory|
      data = JSON.parse(File.read(inventory.path))
      data.fetch('cases').fetch('one')['operations'] = []
      File.write(inventory.path, JSON.generate(data))
      assert_match(/invalid operations/, assert_raises(CiInventory::Error) { CiInventory.new(root: inventory.root) }.message)
      data.fetch('cases')['one#extra'] = data.fetch('cases').fetch('one').merge('operations' => ['one'])
      data.fetch('cases').fetch('one')['operations'] = ['one']
      File.write(inventory.path, JSON.generate(data))
      assert_match(/mixed singleton/, assert_raises(CiInventory::Error) { CiInventory.new(root: inventory.root) }.message)
    end
  end

  def test_duplicate_json_keys_are_rejected_before_inventory_validation
    fixtures = [
      ['one', <<~JSON],
        {"schema_version":1,"cases":{
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":false},
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":false}
        }}
      JSON
      ['one', <<~JSON],
        {"schema_version":1,"cases":{
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":false},
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":true}
        }}
      JSON
      ['schema_version', <<~JSON],
        {"schema_version":1,"schema_version":1,"cases":{
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":false}
        }}
      JSON
      ['cases', <<~JSON],
        {"schema_version":1,
          "cases":{"one":{"test_name":"one","layer":"backend","operations":["one"],"core":false}},
          "cases":{"two":{"test_name":"two","layer":"mock","operations":["two"],"core":false}}
        }
      JSON
      ['core', <<~JSON],
        {"schema_version":1,"cases":{
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":false,"core":false}
        }}
      JSON
      ['core', <<~JSON],
        {"schema_version":1,"cases":{
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":false,"core":true}
        }}
      JSON
      ['one', <<~'JSON'],
        {"schema_version":1,"cases":{
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":false},
          "\u006fne":{"test_name":"one","layer":"backend","operations":["one"],"core":false}
        }}
      JSON
      ['one', <<~'JSON'],
        {"schema_version":1,"cases":{
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":false},
          "\u006fne":{"test_name":"one","layer":"mock","operations":["one"],"core":false}
        }}
      JSON
      ['one', <<~JSON]
        {"schema_version":1,"cases":{
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":false},
          "one":{}
        }}
      JSON
    ]
    with_source_fixture do |root, inventory|
      fixtures.each do |key, source|
        File.write(inventory.path, source)
        error = assert_raises(CiInventory::Error) { CiInventory.new(root:) }
        assert_instance_of JSON::ParserError, error.cause
        assert_match(/\Ainvalid CI inventory:.*duplicate key/i, error.message)
        assert_includes error.message, key
      end
    end
  end

  def test_repeated_properties_in_separate_case_objects_preserve_hash_semantics
    with_source_fixture do |root, inventory|
      File.write(inventory.path, <<~JSON)
        {"schema_version":1,"cases":{
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":false},
          "two":{"test_name":"two","layer":"backend","operations":["one"],"core":false}
        }}
      JSON
      loaded = CiInventory.new(root:)
      assert_equal %w[one two], loaded.ids
      assert_kind_of Hash, loaded.cases
      loaded.cases.each_value { |entry| assert_kind_of Hash, entry }
      assert_equal %w[one two], loaded.ids_for_operations(['one'])
      assert_equal JSON.parse(File.read(inventory.path)).fetch('cases'), JSON.parse(JSON.generate(loaded.cases))
    end
  end

  def test_inventory_parse_and_schema_errors_keep_their_context_and_causes
    with_source_fixture do |root, inventory|
      {
        '{' => [JSON::ParserError, /invalid CI inventory:/],
        '{"schema_version":1}' => [KeyError, /invalid CI inventory:.*cases/],
        '{"schema_version":1,"cases":{"one":{}}}' => [KeyError, /invalid CI inventory:.*test_name/],
        '{"schema_version":2,"cases":{}}' => [nil, /unsupported CI inventory schema/]
      }.each do |source, (cause, diagnostic)|
        File.write(inventory.path, source)
        error = assert_raises(CiInventory::Error) { CiInventory.new(root:) }
        cause ? assert_instance_of(cause, error.cause) : assert_nil(error.cause)
        assert_match diagnostic, error.message
      end
    end
  end

  def test_duplicate_inventory_cli_reports_qualification_error_and_exits_two
    with_source_fixture do |root, inventory|
      File.write(inventory.path, <<~JSON)
        {"schema_version":1,"cases":{
          "one":{"test_name":"one","layer":"backend","operations":["one"],"core":false},
          "one":{"test_name":"one","layer":"mock","operations":["one"],"core":false}
        }}
      JSON
      config = File.join(root, 'tests/ci-selection.yml')
      FileUtils.cp(CiTestSelector.default_config_path, config)
      stdout, stderr, status = Open3.capture3(Gem.ruby, File.expand_path('../tools/select_ci_tests.rb', __dir__),
                                              '--config', config, '--check-inventory')
      assert_equal 2, status.exitstatus
      assert_empty stdout
      assert_match(/CI qualification error: invalid CI inventory:.*duplicate key/i, stderr)
      assert_includes stderr, 'one'
    end
  end

  private

  def with_source_fixture
    Dir.mktmpdir('ci-inventory-') do |root|
      FileUtils.mkdir_p(File.join(root, 'tests/suite'))
      File.write(File.join(root, 'tests/all-tests.nix'), "testLib.makeTests [\n  \"one\"\n]\n")
      File.write(File.join(root, 'tests/suite/one.nix'), "import ../make-test.nix (\n    name = \"one\";\n    testScript = \"\";\n)")
      File.write(File.join(root, 'tests/ci-inventory.json'), JSON.generate({
        'schema_version' => 1,
        'cases' => { 'one' => { 'test_name' => 'one', 'layer' => 'backend', 'operations' => ['one'], 'core' => false } }
      }))
      yield(root, CiInventory.new(root:))
    end
  end
end
