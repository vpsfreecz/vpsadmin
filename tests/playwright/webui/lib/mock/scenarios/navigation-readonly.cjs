const assert = require('node:assert/strict');
const { accounts, apiUser } = require('../accounts.cjs');
const { ok, resourceRow } = require('../http.cjs');

const stamp = '2026-11-01T12:00:00Z';

// Reused only by the seven support/admin/read journeys. These are specific
// overview/status rows, not a resource dispatcher or a successful fallback.
function readonlyOverview() {
  const identity = accounts();
  const environment = resourceRow(11, { label: 'Fixture environment', domain: 'fixture', description: 'Browser fixture environment' });
  const location = resourceRow(12, { label: 'Fixture location', domain: 'fixture', environment, remote_console_server: 'http://console.vpsadmin.test' });
  const node = resourceRow(13, {
    name: 'fixture-node', domain_name: 'fixture-node.example.test', fqdn: 'fixture-node.example.test',
    location, type: 'node', active: true, status: 'online',
    hypervisor_type: 'vpsadminos', maintenance_lock: 'no', maintenance_lock_reason: '',
    kernel: '6.12.0-fixture', cgroup_version: 2, pool_state: 'online', pool_scan: 'none', pool_scan_percent: 0,
    pool_checked_at: stamp, pool_status: 'online', cpu_idle: 99, last_report: stamp, vps_count: 1, vps_free: 9,
    cpus: 4, total_memory: 4096, used_memory: 1024, total_swap: 0, used_swap: 0,
    uptime: 3600, loadavg1: 0.1, loadavg5: 0.1, loadavg15: 0.1, ip_addr: '198.51.100.13', max_vps: 10,
  });
  const userRows = Object.fromEntries(Object.values(identity).map((account) => [account.id, apiUser(account)]));
  const fixtures = {
    ...identity, node: { id: node.id, name: node.name, domainName: node.domain_name, locationId: location.id },
    location: { id: location.id, label: location.label },
    newsLog: { id: 601, message: 'Read-only browser fixture news' },
  };
  const actions = { cluster: ['public_stats'], node: ['public_status', 'show'], location: ['show'], environment: ['show'], news_log: ['index'] };
  const routes = [
    { id: 'overview.stats', method: 'GET', path: '/v7.0/cluster/public_stats', min: 0, max: 100,
      response: { json: ok({ cluster: { user_count: 2, vps_count: 1, ipv4_left: 20 } }) } },
    { id: 'overview.nodes', method: 'GET', path: '/v7.0/nodes/public_status', min: 0, max: 100,
      response: { json: ok({ nodes: [node] }) } },
    { id: 'overview.news', method: 'GET', path: '/v7.0/news_logs', query: { 'news_log[limit]': '5' }, min: 0, max: 100,
      response: { json: ok({ news_logs: [resourceRow(601, { message: fixtures.newsLog.message, en_message: fixtures.newsLog.message, cs_message: fixtures.newsLog.message, created_at: stamp, updated_at: stamp, published_at: stamp })] }) } },
  ];
  return { fixtures, node, location, environment, userRows, routes, actions };
}

// Each caller supplies a finite whitelist of values used by its original UI
// forms. Unknown query fields still fail rather than being ignored.
function queryFields(namespace, fields, metaIncludes = []) {
  return (query) => {
    for (const [key, value] of Object.entries(query)) {
      if (key === '_meta[includes]') {
        assert.ok(metaIncludes.includes(value), `unexpected include ${value}`);
        continue;
      }
      assert.ok(key.startsWith(`${namespace}[`) && key.endsWith(']'), `unexpected query ${key}`);
      const name = key.slice(namespace.length + 1, -1);
      assert.ok(Object.hasOwn(fields, name), `unexpected query ${key}`);
      const expected = fields[name];
      if (typeof expected === 'function') assert.notEqual(expected(value), false, key);
      else if (Array.isArray(expected)) assert.ok(expected.map(String).includes(String(value)), key);
      else assert.equal(String(value), String(expected), key);
    }
    return true;
  };
}

function navigationReadonly() {
  const base = readonlyOverview();
  const { fixtures, node, userRows } = base;
  fixtures.objectHistory = { id: 602, eventType: 'webui_readonly', message: 'Read-only fixture event' };
  fixtures.transactionChain = { id: 701, transactionId: 702, transactionLabel: 'New login', name: 'webui_readonly', label: 'New login', state: 'done' };
  const chain = resourceRow(701, { created_at: stamp, name: 'webui_readonly', label: 'New login', state: 'done', size: 1, progress: 1,
    user: userRows[2], user_session: null,
    concerns: { type: 'affect', objects: [['User', 2]] },
  });
  const transaction = resourceRow(702, { created_at: stamp, started_at: stamp, finished_at: stamp, user: userRows[2],
    node, vps: null, transaction_chain: chain, name: 'user_new_login', label: 'New login', type: 3,
    priority: 10, urgent: false, done: 'done', success: 1, input: '{}', output: '{}', depends_on: null });
  const requestIdentity = (request) => {
    const token = request.headers.authorization?.replace(/^Bearer /, '') || request.headers['x-haveapi-oauth2-token'];
    assert.ok(token === 'fixture-access-1' || token === 'fixture-access-2', 'Readonly transaction read requires a declared identity');
    return token === 'fixture-access-1' ? 1 : 2;
  };
  const chainWire = (row, request) => {
    if (requestIdentity(request) === 1) return row;
    const { user, ...member } = row;
    return member;
  };
  const transactionWire = (request) => {
    if (requestIdentity(request) === 1) return transaction;
    const { user, type, priority, urgent, input, output, ...member } = transaction;
    return { ...member, transaction_chain: chainWire(transaction.transaction_chain, request) };
  };
  const actions = { ...base.actions, node: [...base.actions.node, 'index', 'show'], pool: ['index'], node_system_state: ['index'],
    user: ['show'], object_history: ['index'], transaction_chain: ['index', 'show'], transaction: ['index', 'show'], monitored_event: ['index'] };
  const routes = [...base.routes,
    { id: 'node.show', method: 'GET', path: `/v7.0/nodes/${node.id}`, query: queryFields('node', {}, ['location__environment']), min: 1, max: 8, response: { json: ok({ node }, { path_params: [node.id] }) } },
    { id: 'node.list', method: 'GET', path: '/v7.0/nodes', min: 1, max: 8, response: { json: ok({ nodes: [node] }) } },
    { id: 'node.pools', method: 'GET', path: '/v7.0/pools', query: { 'pool[node]': String(node.id) }, min: 1, max: 4,
      response: { json: ok({ pools: [resourceRow(21, { name: 'fixture-tank', state: 'online', scan: 'none', scan_percent: 0, used_space: 1024, total_space: 4096, available_space: 3072 })] }) } },
    { id: 'node.system-history', method: 'GET', path: '/v7.0/node_system_states', query: { 'node_system_state[node]': String(node.id), 'node_system_state[limit]': '1000' }, min: 1, max: 2,
      response: { json: ok({ node_system_states: [resourceRow(603, { node, cpus: 4, total_memory: 4096, total_swap: 0, cgroup_version: 'cgroup_v2', first_observed_at: stamp, last_observed_at: stamp, current: true })] }) } },
    { id: 'history.list', method: 'GET', path: '/v7.0/object_histories', query: queryFields('object_history', { limit: 25, from_id: 0, object: 'User', object_id: 2, event_type: 'webui_readonly' }, ['user,user_session']), min: 1, max: 2,
      response: { json: ok({ object_histories: [resourceRow(602, { created_at: stamp, user: userRows[2], user_session: null, object: 'User', object_id: 2, event_type: 'webui_readonly', event_data: { message: fixtures.objectHistory.message } })] }, { total_count: 1 }) } },
    { id: 'chain.list', method: 'GET', path: '/v7.0/transaction_chains', query: queryFields('transaction_chain', { limit: 25, name: chain.name, user: 2 }, ['user']), min: 2, max: 8,
      match: (req) => requestIdentity(req), response: (req) => ({ json: ok({ transaction_chains: [chainWire(chain, req)] }, { total_count: 1 }) }) },
    { id: 'chain.show', method: 'GET', path: '/v7.0/transaction_chains/701', query: queryFields('transaction_chain', {}, ['user,user_session']), min: 1, max: 2,
      match: (req) => requestIdentity(req), response: (req) => ({ json: ok({ transaction_chain: chainWire(chain, req) }, { path_params: [chain.id] }) }) },
    { id: 'transaction.list', method: 'GET', path: '/v7.0/transactions', query: queryFields('transaction', { limit: 100, transaction_chain: 701 }, ['user,node']), min: 1, max: 2,
      match: (req) => requestIdentity(req), response: (req) => ({ json: ok({ transactions: [transactionWire(req)] }, { total_count: 1 }) }) },
  ];
  return { fixtures, routes, session: { faviconMax: 6, identities: [fixtures.admin, fixtures.user], userRows, actionsByRole: { admin: actions, user: actions } } };
}

module.exports = { navigationReadonly, readonlyOverview, queryFields, stamp };
