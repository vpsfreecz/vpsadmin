const assert = require('node:assert/strict');
const { ok, resourceRow } = require('../http.cjs');
const { readonlyOverview, queryFields, stamp } = require('./navigation-readonly.cjs');
const { submitted } = require('./support-pages.cjs');

function adminCluster() {
  const base = readonlyOverview();
  const { fixtures, node, environment, location, userRows } = base;
  Object.assign(environment, { can_create_vps: true, can_destroy_vps: true, vps_lifetime: 0, max_vps_count: 10, user_ip_ownership: false });
  const otherLocation = resourceRow(22, { ...location, id: 22, label: 'Fixture other location', domain: 'fixture-other' });
  const node2 = resourceRow(23, { ...node, id: 23, name: 'fixture-node2', domain_name: 'fixture-node2.example.test', location: otherLocation });
  const networks = [51, 52, 53].map((id) => resourceRow(id, { label: `Cluster network ${id}`, address: `198.51.${id}.0`, prefix: 24, ip_version: 4,
    role: 'public_access', protocol: 'ipv4', enabled: true, managed: true, total_count: 254, assigned_count: 1, owned_count: 1,
    available_count: 252, available_to_users: 252, available_to_users_count: 252, used_count: 2, user: null }));
  const template = resourceRow(31, { label: 'Fixture Linux', name: 'fixture-cluster-debian-13-x86_64', os_family: resourceRow(32, { label: 'Linux' }),
    info: '', enabled: true, supported: true, order: 1, hypervisor_type: 'vpsadminos', cgroup_version: 'cgroup_any',
    manage_hostname: true, manage_dns_resolver: true, enable_script: true, enable_cloud_init: true,
    vendor: 'fixture', variant: 'cluster', arch: 'x86_64', distribution: 'debian', version: '13', config: '{}' });
  fixtures.osTemplates = { primary: { id: 31, label: template.label } };
  fixtures.cluster = { nodes: { node1: fixtures.node, node2: { id: 23, name: node2.name, domainName: node2.domain_name } } };
  fixtures.kernelEvidence = { reportedBootId: 601, reconstructedBootId: 602 };
  fixtures.clusterAdmin = {
    environment: { id: 11, label: environment.label, domain: environment.domain, description: environment.description, updatedDescription: 'Fixture environment updated' },
    locations: { base: { id: 12, label: location.label, domain: location.domain }, other: { id: 22, label: otherLocation.label, domain: otherLocation.domain },
      create: { label: 'Created fixture location', editedLabel: 'Edited fixture location', description: 'Created description', editedDescription: 'Edited description',
        domain: 'created-fixture', editedDomain: 'edited-fixture', remoteConsoleServer: 'http://console.vpsadmin.test' } },
    networks: { networkToLocation: { id: 51, label: networks[0].label, cidr: '198.51.51.0/24' },
      locationToNetwork: { id: 52, label: networks[1].label, cidr: '198.51.52.0/24' },
      ipAdd: { id: 53, label: networks[2].label, cidr: '198.51.53.0/24', address: '198.51.53.10/32', hostAddress: '198.51.53.10' } },
    dnsResolver: { label: 'Created fixture resolver', updatedLabel: 'Edited fixture resolver', ip: '198.51.100.53', updatedIp: '198.51.100.54' },
    resourcePackage: { label: 'Created fixture package', updatedLabel: 'Edited fixture package', resourceId: 71, resourceLabel: 'CPU' },
    osTemplate: { osFamilyId: 32, label: 'Created fixture template', vendor: 'webui', variant: 'cluster-admin', arch: 'x86_64', distribution: 'webui-cluster', version: '1' },
    eventLog: { message: 'Created fixture news', updatedMessage: 'Edited fixture news' },
    helpBox: { page: 'cluster', action: 'webui_cluster_admin', content: 'Created fixture help', updatedContent: 'Edited fixture help' },
  };
  const c = fixtures.clusterAdmin;
  const resource = resourceRow(71, { name: 'cpu', label: 'CPU', min: 0, max: 64, unit: 'cores' });
  const state = { locations: [location, otherLocation], dns: [], packages: [], items: [], news: [], help: [], ip: [], host: [],
    locationNetworks: [resourceRow(81, { network: networks[0], location, priority: 1, primary: true, autopick: true, userpick: true })],
    mode: 'observe', maintenance: false };
  const routes = [...base.routes.filter((route) => route.id !== 'overview.news')];
  const read = (id, path, namespace, values, query = {}, options = {}) => routes.push({ id, method: 'GET', path, query, min: 1, max: 100,
    response: (req) => { const value = typeof values === 'function' ? values(req) : values; return { json: ok({ [namespace]: value }, Array.isArray(value) ? { total_count: value.length } : { path_params: value._meta?.path_params || [value.id] }) }; }, ...options });
  const write = (id, method, path, namespace, expected, apply, options = {}) => routes.push({ id, method, path, body: namespace ? submitted(namespace, expected) : {}, min: 1, max: 1,
    response: (req) => { const value = apply(namespace ? req.body[namespace] : {}); return { json: ok(value, value && Object.values(value)[0]?.id ? { path_params: Object.values(value)[0]._meta?.path_params || [Object.values(value)[0].id] } : {}) }; }, ...options });
  read('cluster.stats', '/v7.0/cluster/full_stats', 'cluster', { nodes_online: 1, node_count: 1, vps_running: 1, vps_stopped: 0, vps_suspended: 0, vps_deleted: 0, vps_count: 1, user_active: 2, user_suspended: 0, user_deleted: 0, user_count: 2, ipv4_used: 2, ipv4_count: 254 });
  read('cluster.overview', '/v7.0/nodes/overview_list', 'nodes', [{ ...node, vps_running: 1, vps_free: 9, arc_hitpercent: 99, arc_size: 128, version: 'fixture', last_report: stamp }]);
  read('cluster.environments', '/v7.0/environments', 'environments', [environment]);
  read('cluster.environment', '/v7.0/environments/11', 'environment', environment);
  read('cluster.locations', '/v7.0/locations', 'locations', () => state.locations, queryFields('location', {}, ['environment']));
  for (const id of [12, 22, 33]) read(`location.${id}`, `/v7.0/locations/${id}`, 'location', () => state.locations.find((row) => row.id === id), {}, { min: id === 33 ? 1 : 0 });
  read('cluster.networks', '/v7.0/networks', 'networks', networks, queryFields('network', { usable_for: 'vps' }));
  for (const network of networks) read(`network.${network.id}`, `/v7.0/networks/${network.id}`, 'network', network, {}, { min: network.id === 51 ? 1 : 0 });
  read('cluster.nodes', '/v7.0/nodes', 'nodes', [node], (query) => { if (query['_meta[count]'] !== undefined) { assert.equal(query['_meta[count]'], 'true'); const { '_meta[count]': count, ...fields } = query; return queryFields('node', { location: [12,22,33], limit: 0 })(fields); } return queryFields('node', { type: 'node', state: 'active' })(query); }, { min: 0 });
  for (const row of [node, node2]) read(`node.${row.id}`, `/v7.0/nodes/${row.id}`, 'node', row, queryFields('node', {}, ['location__environment']), { min: 1 });
  read('cluster.users', '/v7.0/users', 'users', Object.values(userRows), queryFields('user', { admin: 'true' }), { min: 0 });
  read('cluster.templates', '/v7.0/os_templates', 'os_templates', [template]);
  routes.push({ id: 'template.usage', method: 'GET', path: '/v7.0/vpses',
    query: { 'vps[os_template]': '31', 'vps[limit]': '0', '_meta[count]': 'true' },
    headers: { authorization: 'Bearer fixture-access-1' }, body: null, min: 2, max: 2, after: ['cluster.templates'],
    match: (req) => req.body === null && req.rawBody === '',
    response: { json: ok({ vpses: [] }, { total_count: 1 }) } });
  read('cluster.template', '/v7.0/os_templates/31', 'os_template', template);
  read('cluster.families', '/v7.0/os_families', 'os_families', [template.os_family]);
  read('cluster.resources', '/v7.0/cluster_resources', 'cluster_resources', [resource]);
  read('cluster.dns', '/v7.0/dns_resolvers', 'dns_resolvers', () => state.dns, queryFields('dns_resolver', { include_universal: ['true', '1'] }, ['location']));
  read('cluster.dns.show', '/v7.0/dns_resolvers/61', 'dns_resolver', () => state.dns[0]);
  write('dns.create', 'POST', '/v7.0/dns_resolvers', 'dns_resolver', { ip_addr: c.dnsResolver.ip, label: c.dnsResolver.label, is_universal: true }, (fields) => { const row = resourceRow(61, { ...fields, ip_addr: c.dnsResolver.ip, location: null }); state.dns = [row]; return { dns_resolver: row }; });
  write('dns.edit', 'PUT', '/v7.0/dns_resolvers/61', 'dns_resolver', { ip_addr: c.dnsResolver.updatedIp, label: c.dnsResolver.updatedLabel, is_universal: true, location: null }, (fields) => { Object.assign(state.dns[0], fields, { ip_addr: c.dnsResolver.updatedIp }); return { dns_resolver: state.dns[0] }; }, { after: ['dns.create'] });
  write('dns.delete', 'DELETE', '/v7.0/dns_resolvers/61', 'dns_resolver', { force: false }, () => { state.dns = []; return {}; }, { after: ['dns.edit'] });
  write('environment.edit', 'PUT', '/v7.0/environments/11', 'environment', { label: environment.label, domain: environment.domain, can_create_vps: true, can_destroy_vps: true, vps_lifetime: 0, max_vps_count: 10, user_ip_ownership: false }, () => ({ environment }));
  write('location.create', 'POST', '/v7.0/locations', 'location', { label: c.locations.create.label, description: c.locations.create.description, environment: 11, has_ipv6: false, remote_console_server: c.locations.create.remoteConsoleServer, domain: c.locations.create.domain }, (fields) => { const row = resourceRow(33, { ...location, ...fields, environment, id: 33 }); state.locations.push(row); return { location: row }; });
  write('location.edit', 'PUT', '/v7.0/locations/33', 'location', { label: c.locations.create.editedLabel, description: c.locations.create.editedDescription, has_ipv6: false, remote_console_server: c.locations.create.remoteConsoleServer, domain: c.locations.create.editedDomain }, (fields) => { Object.assign(state.locations[2], fields, { environment }); return { location: state.locations[2] }; }, { after: ['location.create'] });
  const enabled = (value) => { networks[0].enabled = value; networks[0].available_to_users = value ? 252 : 0; networks[0].available_to_users_count = value ? 252 : 0; return { network: networks[0] }; };
  write('network.disable', 'PUT', '/v7.0/networks/51', 'network', { enabled: false }, () => enabled(false));
  write('network.enable', 'PUT', '/v7.0/networks/51', 'network', { enabled: true }, () => enabled(true), { after: ['network.disable'] });
  read('cluster.packages', '/v7.0/cluster_resource_packages', 'cluster_resource_packages', () => state.packages, queryFields('cluster_resource_package', { user: '' }));
  read('package.show', '/v7.0/cluster_resource_packages/72', 'cluster_resource_package', () => state.packages[0]);
  const packageItemIncludes = (query) => Object.keys(query).length === 1 && query['_meta[includes]'] === 'cluster_resource';
  read('package.items', '/v7.0/cluster_resource_packages/72/items', 'items', () => state.items,
    (query) => Object.keys(query).length === 0 || packageItemIncludes(query), {
      match: (req) => !packageItemIncludes(req.query) || (req.headers.authorization === 'Bearer fixture-access-1'
        && req.body === null && req.rawBody === ''),
    });
  read('package.item', '/v7.0/cluster_resource_packages/72/items/73', 'item', () => state.items[0]);
  write('package.create', 'POST', '/v7.0/cluster_resource_packages', 'cluster_resource_package', { label: c.resourcePackage.label }, (fields) => { state.packages = [resourceRow(72, { ...fields, user: null })]; return { cluster_resource_package: state.packages[0] }; });
  write('package.edit', 'PUT', '/v7.0/cluster_resource_packages/72', 'cluster_resource_package', { label: c.resourcePackage.updatedLabel }, (fields) => { Object.assign(state.packages[0], fields); return { cluster_resource_package: state.packages[0] }; }, { after: ['package.create'] });
  write('package.item.create', 'POST', '/v7.0/cluster_resource_packages/72/items', 'item', { cluster_resource: 71, value: 2 }, (fields) => { state.items = [resourceRow(73, { ...fields, cluster_resource: resource }, [72, 73])]; return { item: state.items[0] }; }, { after: ['package.edit'] });
  write('package.item.edit', 'PUT', '/v7.0/cluster_resource_packages/72/items/73', 'item', { value: 3 }, (fields) => { Object.assign(state.items[0], fields); return { item: state.items[0] }; }, { after: ['package.item.create'] });
  write('package.item.delete', 'DELETE', '/v7.0/cluster_resource_packages/72/items/73', null, {}, () => { state.items = []; return { item: {} }; }, { after: ['package.item.edit'] });
  write('package.delete', 'DELETE', '/v7.0/cluster_resource_packages/72', null, {}, () => { state.packages = []; return { cluster_resource_package: {} }; }, { after: ['package.item.delete'] });
  read('cluster.location-networks', '/v7.0/location_networks', 'location_networks', (req) => state.locationNetworks.filter((row) => (!req.query['location_network[network]'] || row.network.id === Number(req.query['location_network[network]'])) && (!req.query['location_network[location]'] || row.location.id === Number(req.query['location_network[location]']))), queryFields('location_network', { network: [51, 52], location: [12, 22] }, ['location', 'network']));
  for (const [id, netId, priority] of [[82, 51, 42], [83, 52, 43]]) {
    const editIncludes = (query) => Object.keys(query).length === 1 && query['_meta[includes]'] === 'location,network';
    const legacyShowQuery = queryFields('location_network', {}, ['network,location']);
    read(`location-network.${id}`, `/v7.0/location_networks/${id}`, 'location_network', () => state.locationNetworks.find((row) => row.id === id),
      (query) => editIncludes(query) || legacyShowQuery(query), {
        match: (req) => !editIncludes(req.query) || (req.headers.authorization === 'Bearer fixture-access-1'
          && req.body === null && req.rawBody === ''),
      });
    write(`location-network.${id}.create`, 'POST', '/v7.0/location_networks', 'location_network', { network: netId, location: 22, primary: false, priority: 41, autopick: true, userpick: true }, (fields) => { const row = resourceRow(id, { ...fields, network: networks.find((net) => net.id === netId), location: otherLocation }); state.locationNetworks.push(row); return { location_network: row }; });
    write(`location-network.${id}.edit`, 'PUT', `/v7.0/location_networks/${id}`, 'location_network', { primary: false, priority, autopick: true, userpick: false }, (fields) => { Object.assign(state.locationNetworks.find((row) => row.id === id), fields); return { location_network: state.locationNetworks.find((row) => row.id === id) }; }, { after: [`location-network.${id}.create`] });
  }
  read('cluster.ips', '/v7.0/ip_addresses', 'ip_addresses', () => state.ip, queryFields('ip_address', { limit: 20, from_id: 0, usable_for: 'vps', network: 53, version: 4 }, ['user,vps,network']));
  read('cluster.host-ips', '/v7.0/host_ip_addresses', 'host_ip_addresses', () => state.host, queryFields('host_ip_address', { limit: 20, from_id: 0, usable_for: 'vps', network: 53, assigned: false, version: 4 }, ['ip_address__user,ip_address__network_interface__vps,ip_address__network']));
  write('ip.create', 'POST', '/v7.0/ip_addresses', 'ip_address', { addr: c.networks.ipAdd.address, network: 53 }, () => { const ip = resourceRow(91, { addr: c.networks.ipAdd.hostAddress, prefix: 32, network: networks[2], network_interface: null, user: null, state: 'free' }); state.ip = [ip]; state.host = [resourceRow(92, { ip_addr: c.networks.ipAdd.hostAddress, addr: c.networks.ipAdd.hostAddress, reverse_record_value: '', assigned: false, ip_address: ip, user: null, vps: null })]; return { ip_address: ip }; });
  write('template.edit', 'PUT', '/v7.0/os_templates/31', 'os_template', { os_family: 32, label: template.label, info: template.info, enabled: true, supported: true, order: 1, hypervisor_type: template.hypervisor_type, cgroup_version: template.cgroup_version, manage_hostname: true, manage_dns_resolver: true, enable_script: true, enable_cloud_init: true, vendor: template.vendor, variant: template.variant, arch: template.arch, distribution: template.distribution, version: template.version, config: template.config }, () => ({ os_template: template }));
  const languageRows = [resourceRow(1, { code: 'en', label: 'English' }), resourceRow(2, { code: 'cs', label: 'Česky' })];
  read('cluster.languages', '/v7.0/languages', 'languages', languageRows);
  const adminHeader = { authorization: 'Bearer fixture-access-1' };
  read('cluster.admin-language', '/v7.0/users/1', 'user', () => userRows[1], {},
    { min: 5, max: 5, body: null, headers: adminHeader });
  for (const [index, language] of [2, 1, 1, 2, 1].entries()) {
    write(`cluster.language-${index + 1}`, 'PUT', '/v7.0/users/1', 'user', { language }, () => {
      userRows[1].language = languageRows.find((row) => row.id === language);
      return { user: userRows[1] };
    }, { query: {}, headers: adminHeader, body: (value) => { assert.deepEqual(value, { user: { language } }); return true; },
      after: index ? [`cluster.language-${index}`] : [] });
  }
  read('cluster.news', '/v7.0/news_logs', 'news_logs', () => state.news, queryFields('news_log', { limit: 5 }));
  read('news.show', '/v7.0/news_logs/94', 'news_log', () => state.news[0]);
  write('news.create', 'POST', '/v7.0/news_logs', 'news_log', { en_message: c.eventLog.message, cs_message: c.eventLog.message, published_at: (v) => typeof v === 'string' }, (fields) => { state.news = [resourceRow(94, { ...fields, message: fields.en_message, created_at: stamp, updated_at: stamp })]; return { news_log: state.news[0] }; });
  write('news.edit', 'PUT', '/v7.0/news_logs/94', 'news_log', { en_message: c.eventLog.updatedMessage, cs_message: c.eventLog.updatedMessage, published_at: (v) => typeof v === 'string' }, (fields) => { Object.assign(state.news[0], fields, { message: fields.en_message }); return { news_log: state.news[0] }; }, { after: ['news.create'] });
  write('news.delete', 'DELETE', '/v7.0/news_logs/94', null, {}, () => { state.news = []; return { news_log: {} }; }, { after: ['news.edit'] });
  read('cluster.help', '/v7.0/help_boxes', 'help_boxes', () => state.help, queryFields('help_box', { page: 'cluster', action: ['', 'webui_cluster_admin'] }, ['language']));
  const helpViewQuery = (query) => {
    const hasAction = Object.hasOwn(query, 'help_box[action]');
    const keys = ['help_box[view]', 'help_box[limit]', 'help_box[page]'];
    if (hasAction) keys.push('help_box[action]');
    assert.deepEqual(Object.keys(query).sort(), keys.sort());
    assert.equal(query['help_box[view]'], 'true');
    assert.equal(query['help_box[limit]'], '1000');
    const page = query['help_box[page]'];
    const action = query['help_box[action]'];
    if (page === 'about') return !hasAction;
    if (page === 'login') return hasAction && action === 'logout';
    if (page === 'cluster') return !hasAction || [
      'vps', 'environments', 'locations', 'networks', 'ip_addresses', 'host_ip_addresses',
      'sysconfig', 'sysconfig_edit', 'network_enabled', 'dns', 'dns_new', 'dns_edit', 'dns_delete',
      'env_edit', 'location_new', 'location_edit', 'resource_packages', 'resource_packages_new',
      'resource_packages_edit', 'resource_packages_item_edit', 'resource_packages_item_delete',
      'resource_packages_delete', 'network_locations', 'location_networks', 'location_network_add_loctonet',
      'location_network_add_nettoloc', 'location_network_edit', 'ipaddr_add', 'templates', 'templates_edit',
      'template_register', 'newnode', 'node_edit', 'maintenance_lock', 'eventlog', 'log_edit',
      'helpboxes', 'helpboxes_edit',
    ].includes(action);
    return page === 'node' && hasAction && [
      'kernel_parameters', 'sysctls', 'sysctl_history', 'kernel_history', 'software_versions', 'kernel_boot_evidence',
    ].includes(action);
  };
  // Successful domain renders by authored test start: 226:7, 273:17, 357:8,
  // 419:7, 459:6, 502:11, 563:16, 635:6, 676:5, 736:4, 848:13 = 100.
  // Each admin login's about page and logout add two: 100 + 11 * 2 = 122.
  // Mutation/language redirects exit before the footer; their destinations,
  // cancellations, reloads and language returns render it. These contexts
  // never match the fixture's management-only cluster help box.
  routes.push({ id: 'cluster.help-view', method: 'GET', path: '/v7.0/help_boxes', query: helpViewQuery,
    body: null, headers: { authorization: 'Bearer fixture-access-1' }, min: 1, max: 122,
    response: { json: ok({ help_boxes: [] }, { total_count: 0 }) } });
  read('help.show', '/v7.0/help_boxes/95', 'help_box', () => state.help[0]);
  write('help.create', 'POST', '/v7.0/help_boxes', 'help_box', { page: 'cluster', action: 'webui_cluster_admin', content: c.helpBox.content }, (fields) => { state.help = [resourceRow(95, { ...fields, language: null })]; return { help_box: state.help[0] }; });
  write('help.edit', 'PUT', '/v7.0/help_boxes/95', 'help_box', { page: 'cluster', action: 'webui_cluster_admin', content: c.helpBox.updatedContent }, (fields) => { Object.assign(state.help[0], fields, { language: null }); return { help_box: state.help[0] }; }, { after: ['help.create'] });
  write('help.delete', 'DELETE', '/v7.0/help_boxes/95', null, {}, () => { state.help = []; return { help_box: {} }; }, { after: ['help.edit'] });
  write('maintenance.on', 'POST', '/v7.0/cluster/set_maintenance', 'cluster', { lock: true, reason: 'Webui cluster maintenance coverage' }, () => { state.maintenance = true; return { cluster: {} }; });
  write('maintenance.off', 'POST', '/v7.0/cluster/set_maintenance', 'cluster', { lock: false }, () => { state.maintenance = false; return { cluster: {} }; }, { after: ['maintenance.on'] });
  // Only changed and restored choices write to the API. Cancellation, unchanged
  // form submissions and GET reloads have no matching mutation route.
  const configOption = (language, name) => resourceRow(name, { category: 'incident_policy_fixture_alpha', name,
    type: name === 'mode' ? 'String' : 'Integer', value: name === 'mode' ? state.mode : 5, localized: false,
    label: name === 'mode' ? (language === 'cs' ? 'Globální režim pravidla' : 'Global rule mode') : 'Warning limit',
    localized_value: name === 'mode' ? state.mode : 5, description: 'Fixture incident policy setting', min_user_level: 99, value_nullable: name === 'mode' ? false : null,
    choices: name === 'mode' ? [{ value: 'observe', label: language === 'cs' ? 'Pouze sledování' : 'Observation only' }, { value: 'notify', label: language === 'cs' ? 'Pouze upozornění' : 'Warnings only' }, { value: 'enforce', label: language === 'cs' ? 'Upozornění a automatické vypnutí' : 'Warnings and automatic shutdown' }] : null }, ['incident_policy_fixture_alpha', name]);
  for (const name of ['mode', 'warning_limit']) read(`config.${name}`, `/v7.0/system_configs/incident_policy_fixture_alpha/${name}`, 'system_config', (req) => configOption(req.headers['accept-language']?.startsWith('cs') ? 'cs' : 'en', name));
  for (const [id, value, after] of [['changed', 'notify', []], ['restored', 'observe', ['config.save.changed']]]) write(`config.save.${id}`, 'PUT', '/v7.0/system_configs/incident_policy_fixture_alpha/mode', 'system_config', { value }, () => { state.mode = value; return { system_config: configOption('en', 'mode') }; }, { after });
  const evidence = resourceRow(603, { node, kernel_command_line: 'root=fixture quiet console=ttyS0', observed_at: stamp, received_at: stamp, report_schema_version: 1, snapshot_revision: 'fixture-evidence', kernel_source_revision: 'fixture-kernel' });
  const parameters = [['root', 'fixture'], ['quiet', null], ['console', 'ttyS0']].map(([name, value], index) => resourceRow(610 + index, { node, node_kernel_evidence: evidence, position: index, name, value, source: 'current', observed_at: stamp }));
  const reported = resourceRow(601, { node, event_type: 'boot', source: 'node_report', confidence: 'exact', current: true, boot_id: 'fixture-boot', booted_release: node.kernel, reported_release: node.kernel, booted_at: stamp, effective_at: stamp, observed_after: null, observed_before: stamp, node_kernel_evidence: evidence });
  const reconstructed = resourceRow(602, { ...reported, id: 602, source: 'reconstructed_node_status', confidence: 'inferred', booted_at: null, effective_at: null, observed_after: '2026-10-01T11:00:00Z', observed_before: stamp, node_kernel_evidence: null });
  read('node.kernel-history', '/v7.0/nodes/13/kernel_history', 'kernel_histories', [reported, reconstructed], { 'kernel_history[limit]': '500' });
  for (const row of [reported, reconstructed]) read(`kernel.event.${row.id}`, `/v7.0/node_kernel_events/${row.id}`, 'node_kernel_event', row);
  read('kernel.evidence', '/v7.0/node_kernel_evidences/603', 'node_kernel_evidence', evidence);
  read('kernel.evidences', '/v7.0/node_kernel_evidences', 'node_kernel_evidences', [evidence], { 'node_kernel_evidence[node]': '13', 'node_kernel_evidence[limit]': '1' });
  read('kernel.parameters', '/v7.0/node_kernel_parameters', 'node_kernel_parameters', parameters, queryFields('node_kernel_parameter', { node: 13, node_kernel_evidence: 603, source: ['current', 'event'], limit: [1000, 0] }));
  read('kernel.errors', '/v7.0/node_kernel_evidence_errors', 'node_kernel_evidence_errors', [], queryFields('node_kernel_evidence_error', { node: 13, node_kernel_evidence: 603, source: 'event', limit: [1000, 0] }));
  read('node.sysctls', '/v7.0/node_sysctls', 'node_sysctls', [resourceRow(620, { node, name: 'net.ipv4.ip_forward', configured_value: '1', effective_value: '1', available: true })], { 'node_sysctl[node]': '13', 'node_sysctl[source]': 'current', 'node_sysctl[limit]': '1000' });
  read('node.sysctl-history', '/v7.0/node_sysctl_changes', 'node_sysctl_changes', [resourceRow(621, { node, name: 'net.ipv4.ip_forward', before_available: true, before_configured_value: '0', before_effective_value: '0', after_available: true, after_configured_value: '1', after_effective_value: '1', observed_after: stamp, observed_before: stamp })], { 'node_sysctl_change[node]': '13', 'node_sysctl_change[name]': 'net.ipv4.ip_forward', 'node_sysctl_change[limit]': '1000' });
  for (const [resourceName, path, limit, rows] of [['node_software_version', 'node_software_versions', 100, []], ['node_software_deployment', 'node_software_deployments', 500, []], ['node_software_change', 'node_software_changes', 1000, []]]) read(resourceName, `/v7.0/${path}`, path, rows, queryFields(resourceName, { node: 13, source: 'current', limit }));
  const admin = { ...base.actions, vps: ['index'], cluster: ['public_stats', 'full_stats', 'set_maintenance'], node: ['public_status', 'overview_list', 'index', 'show', 'create', 'update'], environment: ['index', 'show', 'update'], location: ['index', 'show', 'create', 'update'], network: ['index', 'show', 'update'], location_network: ['index', 'show', 'create', 'update'], ip_address: ['index', 'show', 'create'], host_ip_address: ['index'],
    dns_resolver: ['index', 'show', 'create', 'update', 'delete'], os_template: ['index', 'show', 'create', 'update'], os_family: ['index', 'show'], user: ['index', 'show', 'update'], language: ['index', 'show'], cluster_resource: ['index', 'show'], cluster_resource_package: ['index', 'show', 'create', 'update', 'delete'], 'cluster_resource_package.item': ['index', 'show', 'create', 'update', 'delete'],
    news_log: ['index', 'show', 'create', 'update', 'delete'], help_box: ['index', 'show', 'create', 'update', 'delete'], system_config: ['index', 'show', 'update'],
    'node.kernel_history': ['index'], node_kernel_event: ['show'], node_kernel_evidence: ['index', 'show'], node_kernel_parameter: ['index'], node_kernel_evidence_error: ['index'], node_sysctl: ['index'], node_sysctl_change: ['index'], node_software_version: ['index'], node_software_deployment: ['index'], node_software_change: ['index'] };
  for (const route of routes.filter((item) => item.method !== 'GET')) route.headers = { authorization: 'Bearer fixture-access-1' };
  return { fixtures, state, routes, session: { faviconMax: 13, maintenanceLock: () => state.maintenance, identities: [fixtures.admin, fixtures.user], userRows, configurationRows: ({ role, language }) => role === 'admin' ? [configOption(language, 'mode'), configOption(language, 'warning_limit')] : [], actionsByRole: { admin, user: base.actions } } };
}

module.exports = { adminCluster };
