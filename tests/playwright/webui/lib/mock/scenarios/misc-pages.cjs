const assert = require('node:assert/strict');
const { ok, resourceRow } = require('../http.cjs');
const { supportSeed, submitted } = require('./support-pages.cjs');
const { queryFields, stamp } = require('./navigation-readonly.cjs');
const { consoleRoutes } = require('../console.cjs');

function miscPages() {
  const base = supportSeed();
  const { fixtures, userRows, vps, node, pool, template } = base;
  const managed = resourceRow(3, { ...userRows[2], id: 3, login: 'fixture-managed', full_name: 'Managed fixture member' });
  userRows[3] = managed;
  const payment = resourceRow(701, { user: managed, accounted_by: userRows[1],
    amount: 300, from_date: stamp, to_date: stamp, created_at: stamp, incoming_payment: null });
  const dataset = resourceRow(41, { name: 'fixture/nas-list', label: 'Fixture NAS', user: userRows[2],
    parent: null, used: 1, compressratio: 1, avail: 1023, quota: 1024, referenced: 1, refcompressratio: 1,
    refquota: 1024, enable_export: true, user_namespace_map: null, full_name: 'fixture/nas-list' });
  const network = resourceRow(51, { label: 'Fixture routed network', address: '198.51.100.0', prefix: 24, ip_version: 4, role: 'public_access' });
  const ip = resourceRow(52, { addr: '198.51.100.101', prefix: 32, network, user: userRows[2],
    host_ip_address_count: 1, reverse_domain: null, enable_ptr: true });
  const host = resourceRow(53, { ip_addr: ip.addr, addr: ip.addr, ip_address: ip, user: userRows[2], vps });
  fixtures.adminMembers = { managed: { id: 3, username: managed.login, userPayment: { id: payment.id } } };
  fixtures.storage = { datasets: { nas_list: { id: dataset.id, name: dataset.name } } };
  fixtures.networking = { hostAddresses: { user_ptr: { id: host.id, ipAddressId: ip.id, routedAddress: `${ip.addr}/${ip.prefix}` } } };
  for (const row of Object.values(userRows)) Object.assign(row, { created_at: stamp, object_state: 'active', expiration_date: null, remind_after_date: null, monthly_payment: 100, paid_until: '2099-01-01T00:00:00Z', mailer_enabled: true, info: '', address: 'Fixture address', password_reset: false, lockout: false, enable_basic_auth: true, enable_token_auth: true, enable_oauth2_auth: true, enable_new_login_notification: true, enable_single_sign_on: true, preferred_logout_all: false, enable_multi_factor_auth: false });
  const state = { data: [], deployed: false };
  const routes = [...base.routes];
  const read = (id, path, namespace, value, query = {}, min = 1, max = 30) => routes.push({ id, method: 'GET', path, query, min, max,
    response: () => { const result = typeof value === 'function' ? value() : value; return { json: ok({ [namespace]: result }, Array.isArray(result) ? { total_count: result.length } : { path_params: result._meta?.path_params || [result.id] }) }; } });
  const write = (id, method, path, namespace, fields, effect, after = []) => routes.push({ id, method, path, body: namespace ? submitted(namespace, fields) : {}, min: 1, max: 1, after,
    response: (req) => ({ json: effect(namespace ? req.body[namespace] : {}) }) });
  for (const row of [userRows[2], managed]) {
    read(`member.${row.id}`, `/v7.0/users/${row.id}`, 'user', row);
    read(`member.${row.id}.mail`, `/v7.0/users/${row.id}/mail_role_recipients`, 'mail_role_recipients', [], {}, 0);
    read(`member.${row.id}.totp`, `/v7.0/users/${row.id}/totp_devices`, 'totp_devices', [], { 'totp_device[enabled]': 'true', 'totp_device[limit]': '0', '_meta[count]': 'true' }, 0);
    read(`member.${row.id}.passkeys`, `/v7.0/users/${row.id}/webauthn_credentials`, 'webauthn_credentials', [], { 'webauthn_credential[enabled]': 'true', 'webauthn_credential[limit]': '0', '_meta[count]': 'true' }, 0);
  }
  const date = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  const isoDate = (expected) => (value) => typeof value === 'string' && value.startsWith(expected) && /T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(value);
  for (const [step, days] of [['week', 7], ['fortnight', 14], ['date', 28], ['never', null]]) {
    const after = step === 'week' ? [] : [`reminder.user.${{ fortnight: 'week', date: 'fortnight', never: 'date' }[step]}`];
    const valid = days === null ? (value) => /^\d{4}-\d{2}-\d{2}T/.test(value) && new Date(value).getFullYear() === new Date().getFullYear() + 1 : isoDate(date(days));
    write(`reminder.user.${step}`, 'PUT', '/v7.0/users/2', 'user', { remind_after_date: valid }, (fields) => { Object.assign(userRows[2], fields); return ok({ user: userRows[2] }, { path_params: [2] }); }, after);
  }
  write('managed.lifetime', 'PUT', '/v7.0/users/3', 'user', { object_state: 'active', expiration_date: isoDate(date(35)) }, (fields) => { Object.assign(managed, fields); return ok({ user: managed }, { path_params: [3] }); });
  write('reminder.managed', 'PUT', '/v7.0/users/3', 'user', { remind_after_date: isoDate(date(42)) }, (fields) => { Object.assign(managed, fields); return ok({ user: managed }, { path_params: [3] }); }, ['managed.lifetime']);
  write('reminder.vps', 'PUT', '/v7.0/vpses/101', 'vps', { remind_after_date: (value) => /^\d{4}-\d{2}-\d{2}T/.test(value) }, (fields) => { Object.assign(vps, fields); return ok({ vps }, { path_params: [101] }); });
  read('managed.state-log', '/v7.0/users/3/state_logs', 'state_logs', [resourceRow(702, { changed_at: stamp, state: 'active', expiration: stamp, remind_after: null, user: userRows[1], reason: '' }, [3, 702])], { '_meta[includes]': 'user' });
  read('userdata.list', '/v7.0/vps_user_data', 'vps_user_data', () => state.data, queryFields('vps_user_data', { limit: 25, user: 2 }, ['user']));
  const script = "#!/bin/sh\r\nprintf 'webui misc user data\\n' > /root/webui-misc.txt\r\n";
  const label = (value) => /^Webui Misc User Data [a-z0-9]+$/.test(value);
  write('userdata.create', 'POST', '/v7.0/vps_user_data', 'vps_user_data', { label, format: 'script', content: script }, (fields) => { state.data = [resourceRow(703, { ...fields, user: userRows[2], created_at: stamp, updated_at: stamp })]; return ok({ vps_user_data: state.data[0] }, { path_params: [703] }); });
  read('userdata.show', '/v7.0/vps_user_data/703', 'vps_user_data', () => state.data[0]);
  write('userdata.edit', 'PUT', '/v7.0/vps_user_data/703', 'vps_user_data', { label: (value) => value === `${state.data[0].label} Edited`, format: 'script', content: script }, (fields) => { Object.assign(state.data[0], fields); return ok({ vps_user_data: state.data[0] }, { path_params: [703] }); }, ['userdata.create']);
  write('userdata.deploy', 'POST', '/v7.0/vps_user_data/703/deploy', 'vps_user_data', { vps: 101 }, () => { state.deployed = true; return ok({}); }, ['userdata.edit']);
  write('userdata.delete', 'DELETE', '/v7.0/vps_user_data/703', null, {}, () => { state.data = []; return ok({}); }, ['userdata.deploy']);
  read('misc.vpses', '/v7.0/vpses', 'vpses', [vps], queryFields('vps', { user: [2, 3], limit: 0, object_state: 'active' }, ['node__location__environment,user,os_template']));
  routes.push({ id: 'misc.vps-count', method: 'GET', path: '/v7.0/vpses', query: { 'vps[user]': '3', 'vps[limit]': '0', '_meta[count]': 'true' }, min: 0, max: 4, response: { json: ok({ vpses: [] }, { count: 0, total_count: 0 }) } });
  read('misc.vps', '/v7.0/vpses/101', 'vps', vps, (query) => {
    if (Object.keys(query).length === 0) return true;
    if (Object.keys(query).length === 1 && query['_meta[includes]'] === 'node__location__environment,user,os_template,user_namespace_map') return true;
    assert.deepEqual(query, { '_meta[0]': 'includes', '_meta[1]': 'node__location' });
    return true;
  });
  const resources = ['cpu', 'memory', 'swap', 'diskspace'].map((name, index) => resourceRow(31 + index, {
    environment: base.environment,
    cluster_resource: resourceRow(31 + index, { name, label: name, min: 0, max: 8192, stepsize: 1 }),
    value: 8192, used: 0, free: 8192,
  }, [2, 31 + index]));
  const windows = Array.from({ length: 7 }, (_, weekday) => ({ weekday, is_open: true, opens_at: 0, closes_at: 1440,
    _meta: { resolved: true, path_params: [101, 1011 + weekday] } }));
  const infoReads = [
    ['hosts', '/v7.0/host_ip_addresses', 'host_ip_addresses', { 'host_ip_address[vps]': '101', 'host_ip_address[assigned]': 'true', '_meta[includes]': 'ip_address__network' }, [host]],
    ['ssh-keys', '/v7.0/vpses/101/ssh_host_keys', 'ssh_host_keys', {}, []],
    ['public-keys', '/v7.0/users/2/public_keys', 'public_keys', {}, []],
    ['netifs', '/v7.0/network_interfaces', 'network_interfaces', { 'network_interface[vps]': '101' }, []],
    ['accounting', '/v7.0/network_interface_accountings', 'network_interface_accountings', { 'network_interface_accounting[vps]': '101', 'network_interface_accounting[year]': String(new Date().getFullYear()), 'network_interface_accounting[month]': String(new Date().getMonth() + 1) }, []],
    ['dns', '/v7.0/dns_resolvers', 'dns_resolvers', { 'dns_resolver[vps]': '101' }, []],
    ['datasets', '/v7.0/datasets', 'datasets', { 'dataset[role]': 'hypervisor', 'dataset[dataset]': '41' }, []],
    ['mounts', '/v7.0/vpses/101/mounts', 'mounts', {}, []],
    ['resources', '/v7.0/users/2/cluster_resources', 'cluster_resources', { 'cluster_resource[environment]': '11', '_meta[includes]': 'environment,cluster_resource' }, resources],
    ['features', '/v7.0/vpses/101/features', 'features', {}, []],
    ['maintenance', '/v7.0/vpses/101/maintenance_windows', 'maintenance_windows', {}, windows, { path_params: [101] }],
    ['namespace', '/v7.0/user_namespace_maps', 'user_namespace_maps', { 'user_namespace_map[user]': '2' }, [vps.user_namespace_map]],
    ['namespace-entries', '/v7.0/user_namespace_maps/43/entries', 'entries', {}, [], { path_params: [43] }],
  ];
  for (const [index, [id, path, namespace, query, rows, meta = {}]] of infoReads.entries()) routes.push({
    id: `info.${id}`, method: 'GET', path, query, body: null,
    headers: { authorization: 'Bearer fixture-access-1' }, match: (req) => req.rawBody === '',
    min: 1, max: 1, after: [index === 0 ? 'misc.vps' : `info.${infoReads[index - 1][0]}`],
    response: { json: ok({ [namespace]: rows }, { total_count: rows.length, ...meta }) },
  });
  write('console.token', 'POST', '/v7.0/vpses/101/console_token', null, {}, () => ok({ console_token: { token: 'fixture-console-101' } }));
  read('misc.templates', '/v7.0/os_templates', 'os_templates', [template], {}, 1);
  read('misc.datasets', '/v7.0/datasets', 'datasets', [dataset], queryFields('dataset', { role: 'primary', limit: [10, 25], user: 2, from_id: 0, dataset: 41 }));
  read('misc.payment', '/v7.0/user_payments/701', 'user_payment', payment);
  read('misc.payments', '/v7.0/user_payments', 'user_payments', [payment], { 'user_payment[user]': '3', '_meta[includes]': 'accounted_by' });
  read('misc.host', '/v7.0/host_ip_addresses/53', 'host_ip_address', host);
  read('misc.ip', '/v7.0/ip_addresses/52', 'ip_address', ip, queryFields('ip_address', {}, ['network,user']));
  routes.push({ id: 'misc.environments', method: 'GET', path: '/v7.0/environments', query: {}, body: null,
    headers: { authorization: 'Bearer fixture-access-1' }, match: (req) => req.rawBody === '',
    min: 1, max: 1, after: ['misc.ip'],
    response: { json: ok({ environments: [base.environment] }, { total_count: 1 }) },
  });
  read('misc.hosts', '/v7.0/host_ip_addresses', 'host_ip_addresses', [host], queryFields('host_ip_address', { ip_address: 52, limit: [25, 100] }, ['user,vps']));
  const readActions = { ...base.actions, language: ['index', 'show'], user: ['show', 'update', 'index'], vps: ['index', 'show', 'update', 'start', 'stop', 'restart', 'passwd', 'boot'], 'vps.console_token': ['create'],
    'user.mail_role_recipient': ['index'], 'user.totp_device': ['index'], 'user.webauthn_credential': ['index'], vps_user_data: ['index', 'show', 'create', 'update', 'deploy', 'delete'],
    user_namespace_map: ['show'], user_namespace: ['show'], pool: ['show'], network: ['show'], dataset: ['index', 'show'], os_template: ['index', 'show'], user_payment: ['index', 'show'], ip_address: ['show'], host_ip_address: ['index', 'show'] };
  for (const route of routes.filter((item) => item.method !== 'GET')) route.headers = { authorization: `Bearer fixture-access-${route.id.startsWith('userdata.') || route.id.startsWith('reminder.user.') ? 2 : 1}` };
  const publicConsole = (req) => {
    assert.equal(req.headers.host, 'console.vpsadmin.test');
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers['x-haveapi-oauth2-token'], undefined);
    assert.equal(req.headers['x-haveapi-auth-token'], undefined);
    return true;
  };
  for (const route of consoleRoutes({ vpsId: 101 }).filter((item) => !item.id.startsWith('console.101.input-'))) {
    route.headers = { host: 'console.vpsadmin.test' };
    route.after = [route.id === 'console.101.page' ? 'console.token' : 'console.101.page'];
    if (route.method === 'GET') {
      route.body = null;
      route.match = (req) => publicConsole(req) && req.rawBody === '';
      route.max = 2;
      if (route.id === 'console.101.page') route.min = 1;
      else route.query = /\/simple-keyboard\.(css|js)$/.test(route.path) ? {} : { 0: '' };
    } else {
      const feedBody = route.body;
      route.query = {};
      route.headers['content-type'] = (value) => ['application/x-www-form-urlencoded; charset=utf-8', 'application/x-www-form-urlencoded; charset=UTF-8'].includes(value);
      route.headers['cache-control'] = 'no-cache';
      route.body = (body) => { feedBody(body); assert.equal(body.keys, ''); return true; };
      route.match = publicConsole;
    }
    routes.push(route);
  }
  const adminActions = { ...readActions, environment: [...readActions.environment, 'index'], ip_address: ['show', 'update'], 'user.state_log': ['index'],
    vps: [...readActions.vps, 'reinstall'], 'vps.ssh_host_key': ['index'], 'vps.mount': ['index'], 'vps.feature': ['index'],
    'user.public_key': ['index'], 'user.cluster_resource': ['index'], cluster_resource: ['show'],
    network_interface: ['index'], network_interface_accounting: ['index'], dns_resolver: ['index'],
    'vps.maintenance_window': ['index'], user_namespace_map: [...readActions.user_namespace_map, 'index'], 'user_namespace_map.entry': ['index'] };
  return { fixtures, state, routes, session: { faviconMax: 5, identities: [fixtures.admin, fixtures.user], userRows, actionsByRole: { admin: adminActions, user: readActions } } };
}
module.exports = { miscPages };
