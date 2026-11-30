const assert = require('node:assert/strict');
const { accounts, apiUser } = require('../accounts.cjs');
const { ok, failure, resourceRow, wire } = require('../http.cjs');

const stamp = '2026-11-01T12:00:00Z';

// These validators and fixed render rows are private to the five VPS journeys.
// A route is added only for an authored call; there is no resource dispatcher.
function fields(namespace, expected) {
  return (body) => {
    assert.deepEqual(Object.keys(body || {}), [namespace]);
    const actual = body[namespace];
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
    for (const [name, value] of Object.entries(expected)) {
      if (typeof value === 'function') assert.notEqual(value(actual[name]), false, name);
      else if (typeof value === 'boolean') assert.ok([value, String(value), value ? '1' : '0'].includes(actual[name]), name);
      else assert.equal(String(actual[name] ?? ''), String(value ?? ''), name);
    }
    return true;
  };
}

function queryFields(namespace, expected, includes = []) {
  return (values) => {
    for (const [key, actual] of Object.entries(values)) {
      if (key === '_meta[0]') { assert.equal(actual, 'includes'); continue; }
      if (key === '_meta[1]') { assert.equal(actual, 'node__location'); continue; }
      if (key === '_meta[includes]') { assert.ok(includes.includes(actual), key); continue; }
      if (key === '_meta[count]') { assert.ok(['1', 'true'].includes(actual), key); continue; }
      assert.ok(key.startsWith(`${namespace}[`) && key.endsWith(']'), key);
      const name = key.slice(namespace.length + 1, -1);
      assert.ok(Object.hasOwn(expected, name), key);
      const value = expected[name];
      if (typeof value === 'function') assert.notEqual(value(actual), false, key);
      else assert.ok((Array.isArray(value) ? value : [value]).map(String).includes(String(actual)), key);
    }
    return true;
  };
}

function vpsFrame(ids) {
  const identity = accounts();
  const secondary = { id: 3, username: 'fixture-secondary', password: 'fixture-secondary-password', level: 1, profile: 'user' };
  const userRows = Object.fromEntries([...Object.values(identity), secondary].map((account) => [account.id, apiUser(account, { object_state: 'active', paid_until: '2099-01-01T00:00:00Z', expiration_date: null })]));
  const environment = resourceRow(11, { id: 11, label: 'Fixture environment', domain: 'fixture', user_ip_ownership: false });
  const location = resourceRow(12, { id: 12, label: 'Fixture location', domain: 'fixture', environment, environment_id: 11, remote_console_server: 'http://console.vpsadmin.test' });
  const secondaryLocation = resourceRow(22, { ...location, id: 22, label: 'Fixture secondary location', domain: 'secondary' });
  const node = resourceRow(13, { id: 13, name: 'fixture-node', domain_name: 'fixture-node.example.test', fqdn: 'fixture-node.example.test', location, location_id: 12, type: 'node', hypervisor_type: 'vpsadminos', status: true, pool_status: true, cgroup_version: 'cgroup_v2', total_swap: 0 });
  const node2 = resourceRow(23, { ...node, id: 23, name: 'fixture-node2', domain_name: 'fixture-node2.example.test', fqdn: 'fixture-node2.example.test', location: secondaryLocation, location_id: 22 });
  const family = resourceRow(30, { id: 30, label: 'Fixture Linux' });
  const primary = resourceRow(31, { id: 31, label: 'Fixture Linux primary', os_family: family, distribution: 'fixture', version: '1', arch: 'x86_64', vendor: 'fixture', variant: 'base', hypervisor_type: 'vpsadminos', enabled: true, info: '' });
  const reinstall = resourceRow(32, { ...primary, id: 32, label: 'Fixture Linux reinstall', version: '2' });
  const resolver = resourceRow(33, { id: 33, label: 'Fixture resolver', addrs: '192.0.2.53', ip_version: 4 });
  const namespace = resourceRow(101, { id: 101, user: userRows[2], user_id: 2, offset: 100000, block_count: 1, size: 65536 });
  const maps = [111, 112].map((id) => resourceRow(id, { label: `Fixture map ${id}`, user_namespace: namespace }));
  const resources = { cpu: 1, memory: 1024, swap: 0, diskspace: 10240, ipv4: 0, ipv4_private: 0, ipv6: 0 };
  const fixtures = {
    ...identity, users: { secondary }, environment, location: { id: 12, label: location.label }, locations: { secondary: { id: 22, label: secondaryLocation.label } },
    node: { id: 13, name: node.name, domainName: node.domain_name, locationId: 12 }, cluster: { nodes: { node2: { id: 23, name: node2.name, domainName: node2.domain_name, locationId: 22 } } },
    osTemplates: { primary, reinstall }, vps: { resources },
  };
  fixtures.user.publicKey = { id: 201, label: 'Fixture public key' };
  fixtures.user.userData = { id: 202, label: 'Fixture saved user data' };
  fixtures.user.userNamespace = namespace;
  fixtures.user.userNamespaceMap = maps[0]; fixtures.user.alternateUserNamespaceMap = maps[1];
  const state = { rows: {}, netifs: {}, features: {}, windows: {}, userRows, created: [], mutations: [] };
  const routes = [];
  const read = (id, path, response, options = {}) => routes.push({ id, method: 'GET', path, min: 0, max: 300, response: (request) => { const reply = response(request); if (reply.status) { reply.response._meta = { ...reply.response._meta, path_params: path.split('/').filter((part) => /^\d+$/.test(part)).map(Number) }; } return { json: wire(reply) }; }, ...options });
  const write = (id, method, path, namespaceName, expected, effect, options = {}) => routes.push({ id, method, path, body: namespaceName ? fields(namespaceName, expected) : {}, min: 1, max: 1,
    response: (request) => { state.mutations.push(id); const reply = effect(namespaceName ? request.body[namespaceName] : {}, request); if (reply.status) { const item = reply.response[namespaceName]; if (item?._meta) reply.response._meta.path_params = item._meta.path_params; } return { json: wire(reply) }; }, ...options });
  const row = (id, overrides = {}) => resourceRow(id, {
    id, hostname: `fixture-vps-${id}`, user: userRows[2], user_id: 2, node, node_id: 13, pool: resourceRow(14, { name: 'Fixture pool', label: 'Fixture pool' }), pool_id: 14,
    os_template: primary, os_template_id: 31, dataset: resourceRow(id + 1000, { dataset_expansion: null }), dataset_id: id + 1000, dataset_in_pool: resourceRow(id + 2000, {}), dataset_in_pool_id: id + 2000,
    user_namespace_map: maps[0], user_namespace_map_id: 111, dns_resolver: resolver, dns_resolver_id: 33,
    ...resources, is_running: true, status: true, created_at: stamp, object_state: 'active', expiration_date: null, info: '',
    cpu_limit: null, cpu_idle: 99, process_count: 12, used_memory: 128, used_swap: 0, used_diskspace: 512, uptime: 3600, loadavg1: 0, loadavg5: 0, loadavg15: 0,
    maintenance_lock: 'no', maintenance_lock_reason: '', admin_lock_type: 'none', admin_lock_reason: '', autostart_enable: true, autostart_priority: 1000,
    manage_hostname: true, enable_network: true, in_rescue_mode: false, allow_admin_modifications: true, start_menu_timeout: 5, cgroup_version: 'cgroup_any', map_mode: 'native', enable_os_template_auto_update: false,
    incident_policies: [], incident_last_stop_at: null, incident_next_stop_allowed_at: null, ...overrides,
  });
  const idQuery = (value) => ids.map(String).includes(String(value));
  const requestIdentity = (request) => {
    const token = request.headers.authorization?.replace(/^Bearer /, '') || request.headers['x-haveapi-oauth2-token'];
    assert.ok(['fixture-access-1', 'fixture-access-2', 'fixture-access-3'].includes(token), 'VPS read requires a declared identity');
    return Number(token.slice(-1));
  };
  const vpsWire = (item, request) => {
    if (requestIdentity(request) === 1) return { ...item };
    const { in_rescue_mode, autostart_enable, autostart_priority, map_mode, info, cpu_limit, ...member } = item;
    return member;
  };
  read('vps.list', '/v7.0/vpses', (request) => {
    let rows = Object.values(state.rows).filter((item) => item.object_state === 'active');
    const from = request.query['vps[from_id]']; if (from) rows = rows.filter((item) => item.id > Number(from));
    const limit = Number(request.query['vps[limit]'] || 25); return ok({ vpses: rows.slice(0, limit).map((item) => vpsWire(item, request)) }, { total_count: rows.length });
  }, { min: 1, match: (request) => requestIdentity(request), query: queryFields('vps', { limit: [1, 25], from_id: (value) => Number(value) === 0 || ids.some((id) => id - 1 === Number(value)), user: [2, 3], node: [13, 23], location: [12, 22], environment: [11], object_state: ['active'], user_namespace_map: [111, 112] }, ['user,node,dataset__dataset_expansion', 'node__location__environment,user,os_template', 'user,node', 'node__location__environment,user,os_template,user_namespace_map']) });
  for (const id of ids) {
    state.netifs[id] = resourceRow(id + 3000, { name: 'eth0', kind: 'veth_routed', type: 'veth_routed', vps: resourceRow(id, {}), vps_id: id, max_tx: 0, max_rx: 0, enable: true });
    state.features[id] = [resourceRow(51, { name: 'lxc', label: 'LXC', description: 'Nested LXC', enabled: false }, [id, 51])];
    state.windows[id] = Array.from({ length: 7 }, (_, weekday) => resourceRow(weekday, { weekday, is_open: true, opens_at: 0, closes_at: 1440, open: 0, close: 1440 }, [id, weekday]));
    read(`vps.show-${id}`, `/v7.0/vpses/${id}`, (request) => state.rows[id] ? ok({ vps: vpsWire(state.rows[id], request) }) : failure('VPS not found'), { min: 1, match: (request) => requestIdentity(request), query: queryFields('vps', {}, ['node__location__environment,user,os_template,user_namespace_map', 'node__location', 'node__location__environment,user,os_template', 'node__location__environment,user', 'node__location,user', 'node', 'user,node__location__environment,os_template']) });
    read(`vps.ssh-${id}`, `/v7.0/vpses/${id}/ssh_host_keys`, () => ok({ ssh_host_keys: [] }));
    read(`vps.features-${id}`, `/v7.0/vpses/${id}/features`, () => ok({ features: state.features[id] }));
    read(`vps.windows-${id}`, `/v7.0/vpses/${id}/maintenance_windows`, () => ok({ maintenance_windows: state.windows[id] }));
    read(`vps.logs-${id}`, `/v7.0/vpses/${id}/state_logs`, () => ok({ state_logs: [] }, { total_count: 0 }), { query: queryFields('state_log', { limit: [25] }) });
    read(`vps.mounts-${id}`, `/v7.0/vpses/${id}/mounts`, () => ok({ mounts: [] }));
  }
  const collection = (id, path, namespaceName, values, accepted = {}, includes = []) => read(id, path, () => ok({ [namespaceName]: values.map((item) => item._meta ? item : resourceRow(item.id, item)) }, { total_count: values.length }), { query: queryFields(({ host_ip_addresses: 'host_ip_address', os_families: 'os_family' }[namespaceName] || namespaceName.replace(/s$/, '')), accepted, includes) });
  collection('locations', '/v7.0/locations', 'locations', [location, secondaryLocation], { environment: [11], has_hypervisor: ['true', 1] }, ['environment']);
  for (const loc of [location, secondaryLocation]) read(`location-${loc.id}`, `/v7.0/locations/${loc.id}`, () => ok({ location: loc }), { query: queryFields('location', {}, ['environment']) });
  read('invalid-location', '/v7.0/locations/999999', () => failure('Location not found'), { query: (values) => {
    assert.ok(Object.keys(values).every((key) => key === '_meta[includes]'));
    return queryFields('location', {}, ['environment'])(values);
  } });
  collection('environments', '/v7.0/environments', 'environments', [environment]);
  collection('nodes', '/v7.0/nodes', 'nodes', [node, node2], { type: ['node'], location: [12, 22], hypervisor_type: ['vpsadminos'] }, ['location', 'location__environment']);
  for (const n of [node, node2]) read(`node-${n.id}`, `/v7.0/nodes/${n.id}`, () => ok({ node: n }), { query: queryFields('node', {}, ['location__environment', 'location']) });
  collection('os-families', '/v7.0/os_families', 'os_families', [family]);
  collection('os-templates', '/v7.0/os_templates', 'os_templates', [primary, reinstall], { hypervisor_type: ['vpsadminos'], node: [13, 23], enabled: ['true', 1], location: [12, 22] });
  for (const tpl of [primary, reinstall]) read(`template-${tpl.id}`, `/v7.0/os_templates/${tpl.id}`, () => ok({ os_template: tpl }));
  read('invalid-template', '/v7.0/os_templates/999999', () => failure('OS template not found'));
  collection('resolvers', '/v7.0/dns_resolvers', 'dns_resolvers', [resolver], { vps: idQuery });
  collection('namespace-maps', '/v7.0/user_namespace_maps', 'user_namespace_maps', maps, { user: [2, 3] });
  for (const map of maps) read(`map-entries-${map.id}`, `/v7.0/user_namespace_maps/${map.id}/entries`, () => ok({ entries: ['uid', 'gid'].map((kind, index) => resourceRow(index + 1, { kind, vps_id: 0, ns_id: 0, count: 65536 }, [map.id, index + 1])) }));
  const clusters = Object.keys(resources).map((name, index) => resourceRow(index + 41, { name, label: name, min: name === 'swap' ? 0 : 1, max: 999999, stepsize: 1, unit: name === 'cpu' ? '' : 'MB', type: 'numeric' }));
  collection('resource-defaults', '/v7.0/default_object_cluster_resources', 'default_object_cluster_resources', clusters.map((resource) => resourceRow(resource.id, { cluster_resource: resource, value: resources[resource.name] })), { environment: [11], class_name: ['Vps'] }, ['cluster_resource']);
  for (const userId of [2, 3]) {
    read(`member-${userId}`, `/v7.0/users/${userId}`, () => ok({ user: userRows[userId] }));
    collection(`resources-${userId}`, `/v7.0/users/${userId}/cluster_resources`, 'cluster_resources', clusters.map((resource) => resourceRow(resource.id, { cluster_resource: resource, environment, value: 999999, used: 0, free: 999999 }, [userId, resource.id])), { environment: [11] }, ['environment,cluster_resource', 'cluster_resource']);
    collection(`config-${userId}`, `/v7.0/users/${userId}/environment_configs`, 'environment_configs', [resourceRow(11, { environment, can_create_vps: true, can_destroy_vps: true, max_vps_count: 100, vps_count: 0 }, [userId, 11])], {}, ['environment']);
    read(`available-${userId}`, `/v7.0/users/${userId}/available_ips`, () => ok({ user: { ipv4: 10, ipv4_private: 10, ipv6: 10 } }), { query: queryFields('user', { location: [12, 22] }) });
    collection(`keys-${userId}`, `/v7.0/users/${userId}/public_keys`, 'public_keys', [resourceRow(201, { label: 'Fixture public key', key: 'ssh-ed25519 fixture', auto_add: true }, [userId, 201])]);
  }
  collection('user-data', '/v7.0/vps_user_data', 'vps_user_data', [resourceRow(202, { user: userRows[2], label: 'Fixture saved user data', format: 'script', content: '#!/bin/sh\ntrue\n' })], { user: [2, 3] });
  read('saved-user-data', '/v7.0/vps_user_data/202', () => ok({ vps_user_data: resourceRow(202, { label: 'Fixture saved user data', format: 'script', content: '#!/bin/sh\ntrue\n' }) }));
  read('netifs', '/v7.0/network_interfaces', (request) => ok({ network_interfaces: [state.netifs[Number(request.query['network_interface[vps]'])]] }), { query: queryFields('network_interface', { vps: idQuery }) });
  read('accounting', '/v7.0/network_interface_accountings', () => ok({ network_interface_accountings: [] }), { query: queryFields('network_interface_accounting', { vps: idQuery, year: [new Date().getFullYear()], month: [new Date().getMonth() + 1] }) });
  read('ip-addresses', '/v7.0/ip_addresses', () => ok({ ip_addresses: [] }), { query: queryFields('ip_address', { network_interface: ids.map((id) => id + 3000), order: ['interface'], vps: idQuery, version: [4], assigned_to_interface: ['false', 0], location: [12, 22], role: ['public_access', 'private_access'], network_enabled: ['true', 1], limit: [1, 25] }, ['network', 'user']) });
  collection('host-addresses', '/v7.0/host_ip_addresses', 'host_ip_addresses', [], { vps: idQuery, network_interface: ids.map((id) => id + 3000), order: ['interface'], assigned: ['true', 'false', 1, 0], version: [4], role: ['public_access', 'private_access'], limit: [25] }, ['ip_address__network', 'ip_address']);
  collection('datasets', '/v7.0/datasets', 'datasets', [], { role: ['hypervisor'], dataset: ids.map((id) => id + 1000), user: [2, 3] });
  collection('chains', '/v7.0/transaction_chains', 'transaction_chains', [], { class_name: ['Vps'], row_id: idQuery, limit: [25] }, ['user']);
  const actions = {
    vps: ['index', 'show', 'create', 'start', 'stop', 'restart', 'passwd', 'deploy_public_key', 'update', 'boot', 'reinstall', 'clone', 'swap_with', 'delete'],
    'vps.feature': ['index', 'update_all'], 'vps.maintenance_window': ['index', 'update', 'update_all'], 'vps.ssh_host_key': ['index'], 'vps.console_token': ['create'], 'vps.mount': ['index'],
    user: ['show', 'available_ips'], 'user.public_key': ['index'], 'user.cluster_resource': ['index'], 'user.environment_config': ['index'],
    location: ['index', 'show'], node: ['index', 'show'], environment: ['index', 'show'], os_family: ['index', 'show'], os_template: ['index', 'show'], dns_resolver: ['index', 'show'], pool: ['show'], cluster_resource: ['show'], user_namespace: ['show'],
    user_namespace_map: ['index', 'show'], 'user_namespace_map.entry': ['index'], vps_user_data: ['index', 'show'], default_object_cluster_resource: ['index'], network_interface: ['index', 'update'], network_interface_accounting: ['index'], ip_address: ['index'], host_ip_address: ['index'], dataset: ['index', 'show'], transaction_chain: ['index'],
  };
  return { fixtures, state, routes, row, read, write, primary, reinstall, node, node2, userRows, maps, actions,
    definition: () => ({ fixtures, state, routes, session: { identities: [...Object.values(identity), secondary], userRows, actionsByRole: { user: actions, admin: { ...actions, 'vps.state_log': ['index'], vps: [...actions.vps, 'migrate', 'replace'] } } } }) };
}

function createStep(frame, id, prefix, overrides = {}) {
  const { state, fixtures, write, row } = frame;
  const { admin = false, start = true, userData, location = 12, node = 13, diskspace = 10240, userNamespaceMap = true, ...extra } = overrides;
  const expected = { hostname: (value) => { assert.match(value, new RegExp(`^${prefix}-[a-z0-9-]+$`)); return true; }, os_template: 31, cpu: 1, memory: 1024, swap: 0, diskspace, ipv4: 0, ipv4_private: 0, ipv6: 0, ...extra };
  if (admin) Object.assign(expected, { user: 2, node, start, info: expected.info || '' }); else Object.assign(expected, { location, ...(userNamespaceMap ? { user_namespace_map: 111 } : {}) });
  if (userData === 'saved') expected.vps_user_data = 202;
  else if (typeof userData === 'string') Object.assign(expected, { user_data_format: 'script', user_data_content: userData });
  write(`create-${id}`, 'POST', '/v7.0/vpses', 'vps', expected, (body) => {
    state.rows[id] = row(id, { hostname: body.hostname, is_running: start, node: node === 23 ? frame.node2 : frame.node, node_id: node });
    state.netifs[id].vps = state.rows[id]; state.created.push(id); return ok({ vps: state.rows[id] }, { path_params: [id] });
  });
  return fixtures;
}

function powerStep(frame, id, step, action, force = false) {
  frame.write(step, 'POST', `/v7.0/vpses/${id}/${action}`, action === 'start' ? null : 'vps', action === 'start' ? {} : { force }, () => {
    frame.state.rows[id].is_running = action !== 'stop'; return ok({});
  }, { after: [`create-${id}`] });
}

function vpsLifecycle() {
  const f = vpsFrame([401]);
  createStep(f, 401, 'webui-vps');
  powerStep(f, 401, 'stop', 'stop'); powerStep(f, 401, 'start', 'start'); powerStep(f, 401, 'restart', 'restart');
  f.write('password', 'POST', '/v7.0/vpses/401/passwd', 'vps', { type: 'simple' }, () => ok({ vps: { password: 'Abcd2345' } }));
  f.write('public-key', 'POST', '/v7.0/vpses/401/deploy_public_key', 'vps', { public_key: 201 }, () => ok({}));
  f.write('resolver-manual', 'PUT', '/v7.0/vpses/401', 'vps', { dns_resolver: null }, () => { f.state.rows[401].dns_resolver = null; f.state.rows[401].dns_resolver_id = null; return ok({ vps: f.state.rows[401] }); });
  f.write('hostname', 'PUT', '/v7.0/vpses/401', 'vps', { hostname: (value) => value === `${f.state.rows[401].hostname}-renamed` }, (body) => { f.state.rows[401].hostname = body.hostname; return ok({ vps: f.state.rows[401] }); });
  f.write('reinstall', 'POST', '/v7.0/vpses/401/reinstall', 'vps', { os_template: 32, vps_user_data: 202 }, () => { f.state.rows[401].os_template = f.reinstall; f.state.rows[401].os_template_id = 32; return ok({ vps: {} }); });
  const definition = f.definition();
  definition.session.faviconMax = 3;
  return definition;
}

module.exports = { vpsLifecycle, vpsFrame, createStep, powerStep, fields, queryFields, stamp, wire };
