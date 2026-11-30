const assert = require('node:assert/strict');
const { accounts, apiUser } = require('../accounts.cjs');
const { ok, failure, resourceRow: rr, wire } = require('../http.cjs');

const stamp = '2026-11-01T12:00:00Z';

// Two finite file journeys, one logical networking-dns runner script. No write
// required by networking is optionalized to accommodate the DNS form-only file.
function networkingDns(section) {
  assert.ok(['networking', 'dns'].includes(section));
  const identity = accounts();
  const secondary = { id: 3, username: 'fixture-secondary', password: 'fixture-secondary-password', level: 1, profile: 'user' };
  const userRows = Object.fromEntries([...Object.values(identity), secondary].map((a) => [a.id, apiUser(a)]));
  const environment = rr(11, { label: 'Fixture environment', domain: 'fixture', user_ip_ownership: true });
  const location = rr(12, { label: 'Fixture location', domain: 'fixture', environment, environment_id: 11 });
  const node = rr(13, { name: 'fixture-node', domain_name: 'fixture-node.example.test', location, location_id: 12, type: 'node', status: true });
  const network = rr(501, { label: 'Fixture general network', address: '192.0.2.0', prefix: 24, ip_version: 4, purpose: 'any', role: 'public_access', enabled: true, primary_location: location, primary_location_id: 12 });
  const locationNetwork = rr(502, { ...network, id: 502, label: 'Fixture location network', address: '198.51.100.0', purpose: 'vps', primary_location: location });
  const exportNetwork = rr(503, { ...network, id: 503, label: 'Fixture export network', address: '203.0.113.0', purpose: 'export' });
  const vpsNames = ['user_host_unassign', 'user_route_assign', 'user_ptr', 'admin_host_unassign', 'admin_route_only', 'admin_route_host', 'admin_ptr', 'ip_release'];
  const vps = Object.fromEntries(vpsNames.map((name, index) => {
    const id = 601 + index;
    return [name, rr(id, { hostname: `fixture-${name}`, user: userRows[2], user_id: 2, node, node_id: 13, networkInterfaceId: id + 1000, networkInterfaceName: 'eth0', is_running: true })];
  }));
  const netifs = Object.values(vps).map((row) => rr(row.networkInterfaceId, { name: 'eth0', vps: row, vps_id: row.id, kind: 'veth_routed', max_tx: 0, max_rx: 0 }));
  const ipNames = ['user_route_assign', 'user_route_unassign', 'admin_owner_edit', 'admin_route_only', 'admin_route_host', 'admin_route_unassign', 'list_free', 'release_reason', 'release_assigned', 'release_exempt', 'release_other_owner', 'release_extra'];
  const ips = Object.fromEntries(ipNames.map((name, index) => {
    const id = 701 + index; const assigned = name.endsWith('unassign');
    const netif = netifs[name.startsWith('admin') ? 3 : 0];
    const owner = userRows[name === 'release_other_owner' ? 3 : 2];
    return [name, rr(id, { addr: `192.0.2.${index + 10}`, prefix: 32, size: 1, network, network_id: 501, user: owner, user_id: owner.id, environment, environment_id: 11, network_interface: assigned ? netif : null, network_interface_id: assigned ? netif.id : null, route_via: null, route_via_id: null })];
  }));
  const hostNames = ['user_host_assign', 'user_host_unassign', 'user_ptr', 'admin_host_assign', 'admin_host_unassign', 'admin_ptr', 'dns_export', 'dns_export_unowned'];
  const hosts = Object.fromEntries(hostNames.map((name, index) => {
    const id = 801 + index; const exportHost = name.startsWith('dns_export');
    const ip = rr(id + 1000, { ...ips.list_free, id: id + 1000, addr: `192.0.2.${index + 100}`, network_interface: exportHost ? rr(1900, { name: 'export0', vps: null, vps_id: null, kind: 'export' }) : null, network_interface_id: exportHost ? 1900 : null, user: name === 'dns_export_unowned' ? null : userRows[2], user_id: name === 'dns_export_unowned' ? null : 2 });
    const netif = exportHost ? ip.network_interface : netifs[vpsNames.indexOf(name) < 0 ? (name.startsWith('admin') ? 3 : 0) : vpsNames.indexOf(name)];
    if (!exportHost) { ip.network_interface = netif; ip.network_interface_id = netif.id; }
    return [name, rr(id, { assigned: !name.endsWith('assign') || name.endsWith('unassign'), addr: ip.addr, prefix: 32, ip_address: ip, ip_address_id: ip.id, ipAddressId: ip.id, user: ip.user, user_id: ip.user_id, network_interface: name.endsWith('assign') && !name.endsWith('unassign') ? null : netif, network_interface_id: name.endsWith('assign') && !name.endsWith('unassign') ? null : netif.id, reverse_record_value: 'fixture.example.test', order: 0 })];
  }));
  const multihost = { user: { ...ips.user_route_assign, newHostAddress: '192.0.2.200' }, admin: { ...ips.admin_route_only, newHostAddress: '192.0.2.201' } };
  const fixtures = { ...identity, users: { secondary }, networking: { network, ipAddresses: ips, hostAddresses: hosts, vps, multihost, accounting: { vpsId: vps.user_ptr.id, networkInterfaceName: 'eth0', year: 2026, month: 11 } }, clusterAdmin: { networks: { networkToLocation: locationNetwork } }, jumpto: { network: exportNetwork, ipAddress: { id: 799, addr: '203.0.113.99' } } };
  const state = { apiReadback: { ip_release_request: {}, mail_log: {}, ip_address: Object.fromEntries(Object.values(ips).map((ip) => [ip.id, ip])) }, mutations: [] };
  const routes = [];
  const query = (namespace, values, includes = []) => (actual) => {
    for (const [key, value] of Object.entries(actual)) {
      if (key === '_meta[count]') { assert.ok(['true', '1'].includes(value)); continue; }
      if (key === '_meta[includes]') { assert.ok(includes.includes(value), `${namespace} includes ${value}`); continue; }
      assert.ok(key.startsWith(`${namespace}[`) && key.endsWith(']'), key);
      const expected = values[key.slice(namespace.length + 1, -1)]; assert.notEqual(expected, undefined, key);
      assert.ok((Array.isArray(expected) ? expected : [expected]).map(String).includes(String(value)), `${key}=${value}`);
    }
    return true;
  };
  const read = (id, path, response, options = {}) => routes.push({ id, method: 'GET', path, min: 0, max: 100, response: (req) => ({ json: wire(response(req)) }), ...options });
  const list = (id, path, namespace, output, rows, values = {}, includes = [], min = 0) => read(id, path, (req) => { const selected = typeof rows === 'function' ? rows(req) : rows; return ok({ [output]: selected }, { total_count: selected.length }); }, { query: query(namespace, values, includes), min });
  const body = (namespace, expected) => (actual) => {
    assert.deepEqual(Object.keys(actual || {}), [namespace]);
    assert.deepEqual(Object.keys(actual[namespace]).sort(), Object.keys(expected).sort());
    for (const [name, value] of Object.entries(expected)) {
      const supplied = actual[namespace][name];
      if (typeof value === 'function') assert.notEqual(value(supplied), false, name);
      else if (Array.isArray(value)) assert.deepEqual(supplied.map(Number).sort((a, b) => a - b), [...value].sort((a, b) => a - b));
      else if (typeof value === 'boolean') assert.ok([value, String(value), value ? '1' : '0'].includes(supplied), name);
      else assert.equal(String(supplied), String(value), name);
    }
    return true;
  };
  const write = (id, method, path, namespace, expected, effect, after = []) => routes.push({ id, method, path, body: namespace ? body(namespace, expected) : {}, min: 1, max: 1, after, response: (req) => { state.mutations.push(id); return { json: wire(effect(namespace ? req.body[namespace] : {})) }; } });
  const userId = (req) => Number((req.headers.authorization || req.headers['x-haveapi-oauth2-token'] || '').match(/fixture-access-(\d+)$/)?.[1] || 2);
  const standard = { limit: [0, 1, 10, 20, 25, 100], from_id: [0], user: [1, 2, 3], vps: Object.values(vps).map((row) => row.id), network: [501, 502, 503], location: [12], environment: [11], version: [4], usable_for: ['vps'], assigned: ['true', 'false', 1, 0], routed: ['true', 1], prefix: [32] };
  list('networks', '/v7.0/networks', 'network', 'networks', (req) => req.query['network[usable_for]'] ? [network, locationNetwork] : [network, locationNetwork, exportNetwork], { limit: [100], from_id: [0], usable_for: ['vps'] }, [], 1);
  list('locations', '/v7.0/locations', 'location', 'locations', [location], { has_hypervisor: ['true', 1], limit: [100], from_id: [0] }, [], 1);
  list('environments', '/v7.0/environments', 'environment', 'environments', [environment], { has_hypervisor: ['true', 1] });
  list('nodes', '/v7.0/nodes', 'node', 'nodes', [node]);
  for (const row of Object.values(vps)) read(`vps-${row.id}`, `/v7.0/vpses/${row.id}`, () => ok({ vps: row }, { path_params: [row.id] }));
  const allHosts = Object.values(hosts);
  const hostRows = (req) => {
    if (req.query['host_ip_address[network]'] === '503') return [];
    const vpsId = req.query['host_ip_address[vps]'];
    return vpsId ? allHosts.filter((h) => h.network_interface?.vps_id === Number(vpsId)) : allHosts;
  };
  list('hosts', '/v7.0/host_ip_addresses', 'host_ip_address', 'host_ip_addresses', hostRows, { ...standard, ip_address: [...Object.values(ips).map((ip) => ip.id), ...allHosts.map((h) => h.ip_address_id)], network_interface: netifs.map((n) => n.id) }, ['ip_address__user,ip_address__network_interface__vps,ip_address__network', 'ip_address__network_interface__vps', 'ip_address__network', 'ip_address__network,network_interface__vps', 'network_interface__vps,ip_address__network', 'network_interface__vps', 'ip_address__network,network_interface__vps__node', 'ip_address__network,network_interface__vps__node__location'], 1);
  for (const host of allHosts) read(`host-${host.id}`, `/v7.0/host_ip_addresses/${host.id}`, () => ok({ host_ip_address: host }, { path_params: [host.id] }), { query: query('host_ip_address', {}, ['ip_address__network,network_interface__vps', 'ip_address__network', 'network_interface__vps,ip_address__network', 'network_interface__vps', 'ip_address__network,ip_address__network_interface__vps']) });
  const actions = { user: ['show'], network: ['index', 'show'], location: ['index', 'show'], environment: ['index', 'show'], node: ['index', 'show'], vps: ['show'], network_interface: ['show'], ip_address: ['show'], host_ip_address: ['index', 'show'], ip_release_request: ['index'] };

  if (section === 'dns') {
    read('dns-seed-vps', '/v7.0/vpses', () => ok({ vpses: Object.values(vps).map((row) => rr(row.id, { hostname: row.hostname })) }, { total_count: 8 }), {
      headers: { authorization: 'Bearer fixture-access-2' }, query: {}, min: 1, max: 1,
    });
    const zoneNames = ['user_update', 'user_delete', 'user_record_create', 'user_dnssec', 'user_record_edit', 'user_record_toggle', 'user_record_ddns', 'user_record_delete', 'user_transfer_log', 'admin_update', 'admin_delete', 'admin_server_zone_add', 'admin_server_zone_delete', 'admin_transfer_add', 'admin_transfer_delete', 'admin_record', 'admin_dnssec', 'admin_log'];
    const zones = Object.fromEntries(zoneNames.map((name, i) => [name, rr(901 + i, { name: `${name.replaceAll('_', '-')}.example.test`, label: name, user: userRows[2], user_id: 2, source: 'internal_source', role: 'forward_role', default_ttl: 3600, defaultTtl: 3600, enabled: true, dnssec_enabled: name.endsWith('dnssec'), email: 'hostmaster@example.test' })]));
    Object.assign(zones.admin_record, { user: null, user_id: null });
    const records = Object.fromEntries(['user_edit', 'user_toggle', 'user_ddns', 'user_delete', 'admin_edit', 'admin_toggle', 'admin_ddns', 'admin_delete'].map((name, i) => {
      const zone = zones[name.startsWith('admin') ? 'admin_record' : `user_record_${name.split('_')[1]}`];
      return [name, rr(1001 + i, { name: name.replaceAll('_', '-'), type: 'A', content: '192.0.2.44', ttl: 3600, priority: 0, enabled: true, dynamic_update_enabled: false, managed: false, comment: '', user: userRows[2], user_id: 2, dns_zone: zone, dns_zone_id: zone.id, zoneId: zone.id })];
    }));
    const server = rr(1101, { name: 'fixture-dns', node, node_id: 13, ipv4: '192.0.2.53', ipv4_addr: '192.0.2.53', ipv6_addr: null, hidden: false, enable_user_dns_zones: true, user_dns_zone_type: 'primary_type' });
    const serverZone = rr(1102, { dns_server: server, dns_server_id: server.id, dns_zone: zones.admin_server_zone_delete, dns_zone_id: zones.admin_server_zone_delete.id, type: 'primary_type', serial: 1, state: 'active', last_check_at: stamp });
    const logServerZone = rr(1103, { ...serverZone, id: 1103, dns_zone: zones.user_transfer_log, dns_zone_id: zones.user_transfer_log.id });
    const transfer = rr(1104, { dns_zone: zones.admin_transfer_delete, dns_zone_id: zones.admin_transfer_delete.id, host_ip_address: hosts.user_ptr, host_ip_address_id: hosts.user_ptr.id, dns_tsig_key: null, dns_tsig_key_id: null });
    const tsigKeys = { user_list: rr(1105, { name: 'fixture-tsig-user', user: userRows[2], user_id: 2, algorithm: 'hmac-sha256', secret: 'Zml4dHVyZQ==' }), admin_delete: rr(1106, { name: 'fixture-tsig-admin', user: userRows[1], user_id: 1, algorithm: 'hmac-sha256', secret: 'Zml4dHVyZQ==' }) };
    fixtures.dns = { server, zones, records, dnssec: { userKeyId: 12345, adminKeyId: 54321 }, serverZones: { delete: serverZone, transferLog: logServerZone }, transfers: { delete: transfer, hostIpAddressId: hosts.user_ptr.id, hostIpAddress: hosts.user_ptr.addr }, tsigKeys, createNames: {}, logs: { recordUser: { id: 1201, zoneId: zones.user_record_edit.id, zoneName: zones.user_record_edit.name, name: records.user_edit.name }, recordAdmin: { id: 1202, zoneId: zones.admin_record.id, zoneName: zones.admin_record.name, name: records.admin_edit.name }, transferUser: { id: 1203, zoneId: zones.user_transfer_log.id, serverZoneId: logServerZone.id, reasonCode: 'fixture_user_transfer' }, transferAdmin: { id: 1204, zoneId: zones.admin_log.id, serverZoneId: logServerZone.id, reasonCode: 'fixture_admin_transfer' } } };
    Object.assign(actions, { dns_zone: ['index', 'show', 'create', 'update', 'delete'], dns_record: ['index', 'show', 'create', 'update', 'delete'], dns_server: ['show'], dns_server_zone: ['index', 'show'], dns_zone_transfer: ['index', 'create'], dnssec_record: ['index'], dns_tsig_key: ['index', 'show'], dns_server_zone_transfer_log: ['index'], dns_record_log: ['index'], dns_resolver: ['index'] });
    list('zones', '/v7.0/dns_zones', 'dns_zone', 'dns_zones', Object.values(zones), { limit: [20, 25], from_id: [0], user: [2], role: ['forward_role'], source: ['internal_source', 'external_source'] }, ['user'], 1);
    for (const zone of Object.values(zones)) read(`zone-${zone.id}`, `/v7.0/dns_zones/${zone.id}`, () => ok({ dns_zone: zone }, { path_params: [zone.id] }));
    list('records', '/v7.0/dns_records', 'dns_record', 'dns_records', (req) => Object.values(records).filter((r) => r.zoneId === Number(req.query['dns_record[dns_zone]'])), { dns_zone: Object.values(zones).map((z) => z.id) }, [], 1);
    for (const record of [records.user_edit, records.admin_edit]) read(`record-${record.id}`, `/v7.0/dns_records/${record.id}`, () => ok({ dns_record: record }, { path_params: [record.id] }), { min: 1 });
    list('dns-servers', '/v7.0/dns_servers', 'dns_server', 'dns_servers', [server], {}, ['node'], 1);
    list('server-zones', '/v7.0/dns_server_zones', 'dns_server_zone', 'dns_server_zones', (req) => {
      const id = req.query['dns_server_zone[dns_zone]']; return id ? [serverZone, logServerZone].filter((row) => row.dns_zone_id === Number(id)) : [serverZone, logServerZone];
    }, { dns_zone: Object.values(zones).map((z) => z.id) }, ['dns_server', 'dns_zone,dns_server', 'dns_zone__user,dns_server'], 1);
    list('transfers', '/v7.0/dns_zone_transfers', 'dns_zone_transfer', 'dns_zone_transfers', (req) => Number(req.query['dns_zone_transfer[dns_zone]']) === transfer.dns_zone_id ? [transfer] : [], { dns_zone: Object.values(zones).map((z) => z.id) }, ['host_ip_address,dns_tsig_key'], 1);
    list('dnssec', '/v7.0/dnssec_records', 'dnssec_record', 'dnssec_records', (req) => [rr(1301, { keyid: Number(req.query['dnssec_record[dns_zone]']) === zones.user_dnssec.id ? 12345 : 54321, dnskey_algorithm: 13, dnskey_pubkey: 'Rml4dHVyZQ==', ds_algorithm: 13, ds_digest_type: 2, ds_digest: 'ABCD' })], { dns_zone: [zones.user_dnssec.id, zones.admin_dnssec.id] }, [], 1);
    list('tsig', '/v7.0/dns_tsig_keys', 'dns_tsig_key', 'dns_tsig_keys', [tsigKeys.user_list], { user: [2], limit: [25], from_id: [0] }, ['user'], 1);
    read('tsig-delete', `/v7.0/dns_tsig_keys/${tsigKeys.admin_delete.id}`, () => ok({ dns_tsig_key: tsigKeys.admin_delete }, { path_params: [tsigKeys.admin_delete.id] }), { min: 1 });
    list('resolvers', '/v7.0/dns_resolvers', 'dns_resolver', 'dns_resolvers', [rr(1302, { label: 'Test resolver', location, location_id: 12, addrs: '192.0.2.53', is_universal: true })], {}, ['location'], 1);
    const recordLogs = Object.values(fixtures.dns.logs).filter((r) => r.zoneName).map((log) => rr(log.id, { created_at: stamp, user: userRows[2], user_id: 2, dns_zone: Object.values(zones).find((z) => z.id === log.zoneId), dns_zone_id: log.zoneId, dns_zone_name: log.zoneName, name: log.name, type: 'A', change_type: 'create_type', transaction_chain_id: null, attr_changes: { content: '192.0.2.44' } }));
    list('record-logs', '/v7.0/dns_record_logs', 'dns_record_log', 'dns_record_logs', recordLogs, { limit: [25], from_id: [0], user: [1], dns_zone: [fixtures.dns.logs.recordUser.zoneId], dns_zone_name: [fixtures.dns.logs.recordAdmin.zoneName], name: recordLogs.map((l) => l.name) }, ['user,dns_zone__user'], 1);
    const transferLogs = [fixtures.dns.logs.transferUser, fixtures.dns.logs.transferAdmin].map((log) => rr(log.id, { dns_server_zone: rr(logServerZone.id, { ...logServerZone, dns_zone: Object.values(zones).find((z) => z.id === log.zoneId) }), dns_server_zone_id: logServerZone.id, reason_code: log.reasonCode, status: 'success', created_at: stamp, started_at: stamp, finished_at: stamp, message: 'Fixture transfer log' }));
    list('transfer-logs', '/v7.0/dns_server_zone_transfer_logs', 'dns_server_zone_transfer_log', 'dns_server_zone_transfer_logs', transferLogs, { limit: [25], dns_zone: [fixtures.dns.logs.transferUser.zoneId, fixtures.dns.logs.transferAdmin.zoneId], dns_server_zone: [logServerZone.id], reason_code: transferLogs.map((l) => l.reason_code) }, ['dns_server_zone__dns_zone,dns_server_zone__dns_server'], 1);
    // These pages inspect forms and hrefs only. Any accidental submission fails.
    for (const [method, path] of [['POST', '/v7.0/dns_zones'], ['PUT', '/v7.0/dns_zones/901'], ['DELETE', '/v7.0/dns_zones/902'], ['POST', '/v7.0/dns_records'], ['PUT', '/v7.0/dns_records/1001'], ['POST', '/v7.0/dns_zone_transfers'], ['POST', '/v7.0/dns_tsig_keys']]) routes.push({ id: `dns-no-write-${routes.length}`, method, path, min: 0, max: 0, response: { json: failure('Unexpected DNS mutation') } });
    const adminActions = { ...actions, dns_server: ['index', 'show'], dns_server_zone: ['index', 'show', 'create', 'delete'], dns_tsig_key: ['index', 'show', 'create', 'delete'] };
    return { fixtures, state, routes, session: { faviconMax: 4, identities: [...Object.values(identity), secondary], userRows, actionsByRole: { user: { ...actions, vps: ['index', 'show'] }, admin: adminActions } } };
  }

  Object.assign(actions, { ip_address: ['index', 'show', 'assign'], network_interface: ['index', 'show'], network_interface_accounting: ['index'], network_interface_monitor: ['index'], ip_address_assignment: ['index'] });
  const allIps = [...Object.values(ips), hosts.dns_export.ip_address, hosts.dns_export_unowned.ip_address];
  list('ips', '/v7.0/ip_addresses', 'ip_address', 'ip_addresses', (req) => req.query['ip_address[network]'] === '503' ? [] : allIps, standard, ['user,vps,network', 'network,network_interface__vps', 'network,network_interface__vps,user', 'network,network_interface__vps__node,user', 'network,network_interface__vps__node__location,user', 'network,network_interface__vps__node', 'network'], 1);
  for (const ip of allIps) read(`ip-${ip.id}`, `/v7.0/ip_addresses/${ip.id}`, () => ok({ ip_address: ip }, { path_params: [ip.id] }), { query: query('ip_address', {}, ['network', 'network,network_interface__vps', 'network,network_interface__vps__node']) });
  list('netifs', '/v7.0/network_interfaces', 'network_interface', 'network_interfaces', (req) => netifs.filter((row) => row.vps_id === Number(req.query['network_interface[vps]'])), { vps: standard.vps }, [], 1);
  for (const n of netifs) read(`netif-${n.id}`, `/v7.0/network_interfaces/${n.id}`, () => ok({ network_interface: n }, { path_params: [n.id] }));
  const accounting = rr(1401, { network_interface: netifs[2], network_interface_id: netifs[2].id, vps: vps.user_ptr, vps_id: vps.user_ptr.id, year: 2026, month: 11, bytes_in: 1024, bytes_out: 2048, packets_in: 10, packets_out: 20, bytes: 3072, user: userRows[2] });
  read('accounting-user-top', '/v7.0/network_interface_accountings/user_top', () => ok({ network_interface_accountings: [{ user: userRows[2], year: 2026, month: 11, bytes: 3072, bytes_in: 1024, bytes_out: 2048, packets: 30, packets_in: 10, packets_out: 20 }] }), {
    headers: { authorization: 'Bearer fixture-access-1' }, body: null, match: (req) => req.rawBody === '', min: 1, max: 1,
    query: { '_meta[includes]': 'user', 'network_interface_accounting[limit]': '25', 'network_interface_accounting[year]': '2026', 'network_interface_accounting[month]': '11' },
  });
  list('accounting', '/v7.0/network_interface_accountings', 'network_interface_accounting', 'network_interface_accountings', [accounting], { ...standard, year: [2026], month: [11], direction: ['both'], order: ['descending'] }, ['network_interface__vps__user', 'network_interface__vps__node', 'network_interface__vps__node__location', 'network_interface__vps__node,user'], 1);
  list('monitor', '/v7.0/network_interface_monitors', 'network_interface_monitor', 'network_interface_monitors', [rr(1402, { network_interface: netifs[2], network_interface_id: netifs[2].id, bytes_in: 100, bytes_out: 200, packets_in: 1, packets_out: 2, delta: 1, created_at: stamp })], standard, ['network_interface__vps__node'], 1);
  list('assignments', '/v7.0/ip_address_assignments', 'ip_address_assignment', 'ip_address_assignments', [ips.user_route_unassign, ips.admin_route_unassign].map((ip, i) => rr(1403 + i, { ip_address: ip, ip_address_id: ip.id, ip_addr: ip.addr, ip_prefix: ip.prefix, vps: netifs[i ? 3 : 0].vps, user: userRows[2], from_date: stamp, to_date: null, reconstructed: false, assigned_by_chain: null, unassigned_by_chain: null, network_interface: netifs[i ? 3 : 0], network_interface_id: netifs[i ? 3 : 0].id, created_at: stamp, assigned_at: stamp, unassigned_at: null })), { ...standard, ip_addr: [ips.user_route_unassign.addr, ips.admin_route_unassign.addr], ip_prefix: [32], order: ['newest'] }, ['user,vps,ip_address', 'network_interface__vps,user', 'network_interface__vps', 'network_interface__vps__node,user', 'network_interface__vps__node,ip_address__network'], 1);
  list('empty-requests', '/v7.0/ip_release_requests', 'ip_release_request', 'ip_release_requests', (req) => Object.values(state.apiReadback.ip_release_request).filter((r) => r.user.id === userId(req)), { limit: [25], from_id: [0], ip_address: Object.values(ips).map((ip) => ip.id) });
  addCampaign();
  const adminActions = { ...actions, node: ['index', 'show', 'overview_list'], network_interface_accounting: ['index', 'user_top'], cluster: ['full_stats'], ip_release_campaign: ['index', 'show', 'candidates', 'create', 'update', 'exempt', 'notify', 'release'], 'ip_release_campaign.address': ['index'], 'ip_release_campaign.attempt': ['index', 'show'], 'ip_release_campaign.notice': ['index'], 'ip_release_request.address': ['index'], 'ip_release_request.notice': ['index'] };
  const userActions = { ...actions, ip_release_request: ['index', 'show', 'keep'], 'ip_release_request.address': ['index'] };
  return { fixtures, state, routes, session: { faviconMax: 11, identities: [...Object.values(identity), secondary], userRows, actionsByRole: { user: userActions, admin: adminActions } } };

  function addCampaign() {
    const campaignId = 1501; const requestId = 1502; const otherRequestId = 1503;
    const selected = [ips.release_reason, ips.release_assigned, ips.release_exempt, ips.release_other_owner];
    const selectedIds = selected.map((ip) => ip.id);
    const campaign = rr(campaignId, { deadline: '2099-01-01T12:00:00Z', allow_keep: true, closed_at: null, total_ip_count: 4, to_release_ip_count: 4, kept_ip_count: 0, can_send_initial_notices: true, can_send_reminders: false, can_release: true, latest_release_attempt_id: null, latest_release_attempt: null });
    const addressRows = selected.map((ip, i) => rr(ip.id, { address: ip.addr, prefix: 32, location_label: location.label, original_user_id: ip.user_id, user_login: ip.user.login, protection: 'eligible', keep_reason: null, kept_at: null, exemption_reason: null, exempted_at: null, last_result: null, released_at: null, cleanup_state: null, assign_ip_address_id: ip.id }, [campaignId, ip.id]));
    state.campaign = null; state.campaignAddresses = addressRows; state.notices = []; state.attempts = [];
    const syncCounts = (eligible, kept) => { campaign.to_release_ip_count = eligible; campaign.kept_ip_count = kept; };
    const request = (id, owner) => rr(id, { ip_release_campaign_id: campaignId, ip_release_campaign: campaign, user: userRows[owner], user_id: owner, original_user_id: owner, user_login: userRows[owner].login, deadline: campaign.deadline, allow_keep: true, can_keep: true, can_assign: true, closed_at: null, mail_log: null });
    const page = { limit: [25, 100], from_id: [0] };
    read('cluster-full-stats', '/v7.0/cluster/full_stats', () => ok({ cluster: { nodes_online: 1, node_count: 1, vps_running: 8, vps_stopped: 0, vps_suspended: 0, vps_deleted: 0, vps_count: 8, user_active: 3, user_suspended: 0, user_deleted: 0, user_count: 3, ipv4_used: 4, ipv4_count: 256 } }), { min: 1, max: 4 });
    read('cluster-node-overview', '/v7.0/nodes/overview_list', () => ok({ nodes: [rr(node.id, {
      domain_name: node.domain_name, maintenance_lock: 'no', maintenance_lock_reason: '', last_report: stamp,
      vps_running: 8, uptime: 3600, loadavg5: 0.1, cpu_iowait: 0, cpu_idle: 99,
      total_memory: 4096, used_memory: 1024, arc_size: 128, arc_hitpercent: 99, version: 'fixture', kernel: '6.12.0-fixture',
    })] }), { query: {}, body: null, headers: { authorization: 'Bearer fixture-access-1' }, match: (req) => req.rawBody === '', min: 1, max: 1 });
    list('campaigns', '/v7.0/ip_release_campaigns', 'ip_release_campaign', 'ip_release_campaigns', () => state.campaign ? [campaign] : [], page, [], 1);
    list('candidates', '/v7.0/ip_release_campaigns/candidates', 'ip_release_campaign', 'ip_release_campaigns', [...selected, ips.release_extra], { limit: [100], from_id: [0], access: ['public_access'], versions: ['4'], networks: [''], locations: [''] }, ['user,network__primary_location'], 1);
    // The campaign form's all-rows reads use three complete admin-only tuples.
    // Keep the existing list predicates for every other request shape.
    for (const [id, query] of Object.entries({
      networks: { 'network[limit]': '500', 'network[from_id]': '0' },
      locations: { 'location[limit]': '500', 'location[from_id]': '0' },
      candidates: { 'ip_release_campaign[access]': 'public_access', 'ip_release_campaign[versions]': '4', 'ip_release_campaign[networks]': '', 'ip_release_campaign[locations]': '', 'ip_release_campaign[limit]': '500', 'ip_release_campaign[from_id]': '0' },
    })) {
      const route = routes.find((candidate) => candidate.id === id);
      const legacyQuery = route.query;
      const complete = (actual) => Object.keys(actual).length === Object.keys(query).length
        && Object.entries(query).every(([key, value]) => actual[key] === value);
      route.query = (actual) => complete(actual) || legacyQuery(actual);
      route.match = (req) => !complete(req.query) || (req.headers.authorization === 'Bearer fixture-access-1'
        && req.body === null && req.rawBody === '');
    }
    write('campaign-create', 'POST', '/v7.0/ip_release_campaigns', 'ip_release_campaign', { deadline: (v) => { assert.match(v, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/); return true; }, allow_keep: true, addresses: selectedIds }, (values) => { campaign.deadline = values.deadline; state.campaign = campaign; return ok({ ip_release_campaign: campaign }, { path_params: [campaignId] }); }, ['candidates']);
    read('campaign-show', `/v7.0/ip_release_campaigns/${campaignId}`, () => ok({ ip_release_campaign: campaign }, { path_params: [campaignId] }), { min: 1 });
    list('campaign-addresses', `/v7.0/ip_release_campaigns/${campaignId}/addresses`, 'address', 'addresses', addressRows, page, [], 1);
    const addressesRoute = routes.find((route) => route.id === 'campaign-addresses');
    const legacyAddressesQuery = addressesRoute.query;
    const completeAddressesQuery = (query) => Object.keys(query).length === 2
      && query['address[limit]'] === '500' && query['address[from_id]'] === '0';
    addressesRoute.query = (query) => completeAddressesQuery(query) || legacyAddressesQuery(query);
    addressesRoute.match = (req) => !completeAddressesQuery(req.query) || (req.headers.authorization === 'Bearer fixture-access-1'
      && req.body === null && req.rawBody === '');
    const exempt = (indexes, reason, remove = false) => indexes.forEach((index) => Object.assign(addressRows[index], { protection: remove ? 'eligible' : 'exempted', exemption_reason: remove ? null : reason, exempted_at: remove ? null : stamp, exempted_by_id: remove ? null : 1, exempted_by_login: remove ? null : userRows[1].login }));
    write('exempt-blank-error', 'POST', `/v7.0/ip_release_campaigns/${campaignId}/exempt`, 'ip_release_campaign', { addresses: selectedIds, remove: false, reason: ' ' }, () => failure('Enter a reason', { reason: ['is required'] }), ['campaign-create']);
    write('exempt-all', 'POST', `/v7.0/ip_release_campaigns/${campaignId}/exempt`, 'ip_release_campaign', { addresses: selectedIds, remove: false, reason: 'Batch reservation <script>window.unexpected = true</script>' }, (v) => { exempt([0, 1, 2, 3], v.reason); syncCounts(0, 4); return ok({ ip_release_campaign: campaign }, { path_params: [campaignId] }); }, ['exempt-blank-error']);
    write('remove-exemptions', 'POST', `/v7.0/ip_release_campaigns/${campaignId}/exempt`, 'ip_release_campaign', { addresses: selectedIds, remove: true }, () => { exempt([0, 1, 2, 3], null, true); syncCounts(4, 0); return ok({ ip_release_campaign: campaign }, { path_params: [campaignId] }); }, ['exempt-all']);
    write('initial-notices', 'POST', `/v7.0/ip_release_campaigns/${campaignId}/notify`, 'ip_release_campaign', { event: 'requested' }, () => {
      campaign.can_send_initial_notices = false; campaign.can_send_reminders = true;
      const first = request(requestId, 2); const other = request(otherRequestId, 3);
      first.mail_log = rr(1601, {}); other.mail_log = rr(1602, {});
      state.apiReadback.ip_release_request = { [requestId]: first, [otherRequestId]: other };
      state.apiReadback.mail_log[1601] = { text_html: `<a href="http://webui.vpsadmin.test/?page=ip_release&amp;action=request&amp;id=${requestId}">Open in vpsAdmin</a>` };
      state.notices.push(rr(1701, { created_at: stamp, event: 'requested', subject: 'Unused IP address planned for release', original_user_id: 2, user_login: userRows[2].login, created_by_id: 1, created_by_login: userRows[1].login }, [campaignId, 1701]));
      return ok({ ip_release_campaign: campaign }, { path_params: [campaignId] });
    }, ['remove-exemptions']);
    write('scoped-exemptions', 'POST', `/v7.0/ip_release_campaigns/${campaignId}/exempt`, 'ip_release_campaign', { addresses: [selectedIds[2], selectedIds[3]], remove: false, reason: 'Approved reservation' }, (v) => { exempt([2, 3], v.reason); syncCounts(2, 2); return ok({ ip_release_campaign: campaign }, { path_params: [campaignId] }); }, ['initial-notices']);
    for (const [id, owner] of [[requestId, 2], [otherRequestId, 3]]) {
      read(`request-${id}`, `/v7.0/ip_release_requests/${id}`, () => ok({ ip_release_request: state.apiReadback.ip_release_request[id] }, { path_params: [id] }), { min: 1 });
      list(`request-addresses-${id}`, `/v7.0/ip_release_requests/${id}/addresses`, 'address', 'addresses', () => addressRows.filter((r) => r.original_user_id === owner).map((r) => rr(r.id, r, [id, r.id])), page, [], 1);
      const requestAddresses = routes.find((route) => route.id === `request-addresses-${id}`);
      const legacyRequestQuery = requestAddresses.query;
      const completeRequestQuery = (query) => Object.keys(query).length === 2
        && query['address[limit]'] === '500' && query['address[from_id]'] === '0';
      requestAddresses.query = (query) => completeRequestQuery(query) || legacyRequestQuery(query);
      requestAddresses.match = (req) => !completeRequestQuery(req.query) || (req.headers.authorization === `Bearer fixture-access-${owner}`
        && req.body === null && req.rawBody === '');
    }
    write('user-keep', 'POST', `/v7.0/ip_release_requests/${requestId}/keep`, 'ip_release_request', { addresses: [selectedIds[0]], reason: 'Migration <script>window.unexpected = true</script>' }, (v) => { Object.assign(addressRows[0], { protection: 'kept', keep_reason: v.reason, kept_at: stamp, kept_by_id: 2, kept_by_login: userRows[2].login }); syncCounts(1, 3); return ok({ ip_release_request: state.apiReadback.ip_release_request[requestId] }, { path_params: [requestId] }); }, ['scoped-exemptions']);
    write('assign-release-ip', 'POST', `/v7.0/ip_addresses/${ips.release_assigned.id}/assign`, 'ip_address', { network_interface: vps.ip_release.networkInterfaceId }, () => { addressRows[1].protection = 'assigned'; syncCounts(0, 4); return ok({}); }, ['user-keep']);
    read('assigned-vps-transaction-page', '/v7.0/transaction_chains', () => ok({ transaction_chains: [] }, { total_count: 0 }), {
      query: { 'transaction_chain[limit]': '25', '_meta[includes]': 'user', 'transaction_chain[class_name]': 'Vps', 'transaction_chain[row_id]': '608' },
      body: null, headers: { authorization: 'Bearer fixture-access-2' }, after: ['assign-release-ip'], min: 0, max: 122,
      match: (req) => req.rawBody === '' && state.campaign !== null && addressRows[1].protection === 'assigned',
    });
    write('disable-keep', 'PUT', `/v7.0/ip_release_campaigns/${campaignId}`, 'ip_release_campaign', { deadline: (v) => v === campaign.deadline, allow_keep: false }, () => { campaign.allow_keep = false; for (const r of Object.values(state.apiReadback.ip_release_request)) r.can_keep = false; addressRows[0].protection = 'eligible'; syncCounts(1, 3); return ok({ ip_release_campaign: campaign }, { path_params: [campaignId] }); }, ['assign-release-ip']);
    write('reminder', 'POST', `/v7.0/ip_release_campaigns/${campaignId}/notify`, 'ip_release_campaign', { event: 'reminder' }, () => {
      state.apiReadback.ip_release_request[requestId].mail_log = rr(1603, {}); state.apiReadback.mail_log[1603] = { subject: 'Reminder: unused IP address planned for release', text_plain: `Unused address ${ips.release_reason.addr}` };
      state.notices.push(rr(1702, { created_at: stamp, event: 'reminder', subject: 'Reminder: unused IP address planned for release', original_user_id: 2, user_login: userRows[2].login, created_by_id: 1, created_by_login: userRows[1].login }, [campaignId, 1702])); return ok({ ip_release_campaign: campaign }, { path_params: [campaignId] });
    }, ['disable-keep']);
    write('release', 'POST', `/v7.0/ip_release_campaigns/${campaignId}/release`, null, {}, () => {
      const attempt = rr(1801, { state: 'released', created_at: stamp, created_by_id: 1, created_by_login: userRows[1].login, ip_count: 1, transaction_chain: rr(1901, {}), transaction_chain_id: 1901, error: null }, [campaignId, 1801]);
      campaign.closed_at = stamp; campaign.latest_release_attempt_id = attempt.id; campaign.latest_release_attempt = attempt; campaign.can_release = false; campaign.can_send_reminders = false;
      Object.assign(addressRows[0], { protection: 'released', last_result: 'released', released_at: stamp, cleanup_state: 'done' }); syncCounts(0, 3); state.attempts.push(attempt);
      for (const r of Object.values(state.apiReadback.ip_release_request)) { r.closed_at = stamp; r.can_keep = false; r.can_assign = false; }
      return ok({ ip_release_campaign: attempt }, { path_params: [campaignId] });
    }, ['reminder']);
    list('attempts', `/v7.0/ip_release_campaigns/${campaignId}/attempts`, 'attempt', 'attempts', () => state.attempts, { limit: [100], from_id: [0] }, [], 1);
    list('notices', `/v7.0/ip_release_campaigns/${campaignId}/notices`, 'notice', 'notices', () => state.notices, page, [], 1);
  }
}

module.exports = { networkingDns };
