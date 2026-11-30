const assert = require('node:assert/strict');
const { accounts, apiUser } = require('../accounts.cjs');
const { ok, resourceRow, wire } = require('../http.cjs');

function userns() {
  const identity = accounts();
  const userRows = Object.fromEntries(Object.values(identity).map((account) => [account.id, apiUser(account)]));
  const namespace = resourceRow(101, { user: userRows[2], user_id: 2, offset: 100000, block_count: 1, size: 65536 });
  const entry = (id, kind, vps_id, ns_id, count) => resourceRow(id, { kind, vps_id, ns_id, count }, [id <= 1002 ? 111 : id <= 1006 ? 112 : 114, id]);
  const maps = {
    111: resourceRow(111, { label: 'Fixture stable map', user_namespace: namespace }),
    112: resourceRow(112, { label: 'Fixture editable map', user_namespace: namespace }),
  };
  const entries = {
    111: [entry(1001, 'uid', 0, 0, namespace.size), entry(1002, 'gid', 0, 0, namespace.size)],
    112: [entry(1003, 'uid', 0, 0, 100), entry(1004, 'gid', 0, 0, 100)],
    113: [], 114: [],
  };
  const fixtures = { ...identity };
  fixtures.user.userNamespace = { id: 101, offset: namespace.offset, blockCount: 1, size: namespace.size };
  fixtures.user.userNamespaceMap = { id: 111, label: maps[111].label };
  fixtures.user.editableUserNamespaceMap = { id: 112, label: maps[112].label, entries: { uid: { vpsId: 0, nsId: 0, count: 100 } } };
  const state = { maps, entries };
  const routes = [];
  const query = (namespaceName, allowed, includes = []) => (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (key === '_meta[includes]') { assert.ok(includes.includes(value)); continue; }
      if (key === '_meta[count]') { assert.ok(['true', '1'].includes(value)); continue; }
      assert.ok(key.startsWith(`${namespaceName}[`) && key.endsWith(']'), key);
      const name = key.slice(namespaceName.length + 1, -1);
      assert.ok(Object.hasOwn(allowed, name), key);
      assert.ok(allowed[name].map(String).includes(String(value)), key);
    }
    return true;
  };
  const fields = (namespaceName, expected) => (body) => {
    assert.deepEqual(Object.keys(body || {}), [namespaceName]);
    assert.deepEqual(Object.keys(body[namespaceName]).sort(), Object.keys(expected).sort());
    for (const [key, value] of Object.entries(expected)) {
      const actual = body[namespaceName][key];
      if (typeof value === 'function') assert.notEqual(value(actual), false, key);
      else assert.equal(String(actual), String(value), key);
    }
    return true;
  };
  const read = (id, path, response, options = {}) => routes.push({ id, method: 'GET', path, min: 1, max: 80, response: () => { const envelope = response(); envelope.response._meta.path_params = path.split('/').filter((part) => /^\d+$/.test(part)).map(Number); return { json: wire(envelope) }; }, ...options });
  const write = (id, method, path, namespaceName, expected, effect, after = []) => routes.push({
    id, method, path, body: fields(namespaceName, expected), min: 1, max: 1, after,
    response: (request) => { const envelope = effect(request.body[namespaceName]); const row = envelope.response?.[namespaceName]; if (row?._meta) envelope.response._meta.path_params = row._meta.path_params; return { json: wire(envelope) }; },
  });
  read('namespace.list', '/v7.0/user_namespaces', () => ok({ user_namespaces: [namespace] }, { total_count: 1 }), {
    query: query('user_namespace', { limit: [0, 1, 25], user: [2], block_count: [1], size: [65536] }),
  });
  read('namespace.show', '/v7.0/user_namespaces/101', () => ok({ user_namespace: namespace }));
  read('map.list', '/v7.0/user_namespace_maps', () => ok({ user_namespace_maps: Object.values(maps) }, { total_count: Object.keys(maps).length }), {
    query: query('user_namespace_map', { limit: [25], user: [2], user_namespace: [101] }, ['user_namespace']),
  });
  for (const id of [111, 112, 113, 114]) {
    read(`map.${id}`, `/v7.0/user_namespace_maps/${id}`, () => ok({ user_namespace_map: maps[id] }), { min: id === 113 ? 0 : 1 });
    read(`entries.${id}`, `/v7.0/user_namespace_maps/${id}/entries`, () => ok({ entries: entries[id] }), { min: id === 113 ? 0 : 1 });
  }
  const renamed = (value) => /^Fixture editable map [a-z0-9]+$/.test(value);
  write('map.rename', 'PUT', '/v7.0/user_namespace_maps/112', 'user_namespace_map', { user_namespace: 101, label: renamed }, (body) => { maps[112].label = body.label; return ok({ user_namespace_map: maps[112] }); });
  write('map.restore-label', 'PUT', '/v7.0/user_namespace_maps/112', 'user_namespace_map', { user_namespace: 101, label: 'Fixture editable map' }, () => { maps[112].label = 'Fixture editable map'; return ok({ user_namespace_map: maps[112] }); }, ['map.rename']);
  for (const [step, count, after] of [['edit', 101, ['map.rename']], ['restore', 100, ['entry.delete-gid']]]) {
    write(`uid.${step}`, 'PUT', '/v7.0/user_namespace_maps/112/entries/1003', 'entry', { vps_id: 0, ns_id: 0, count }, () => { entries[112][0].count = count; return ok({ entry: entries[112][0] }); }, after);
    write(`gid.${step}`, 'PUT', '/v7.0/user_namespace_maps/112/entries/1004', 'entry', { vps_id: 0, ns_id: 0, count: 100 }, () => ok({ entry: entries[112][1] }), after);
  }
  for (const [kind, id] of [['uid', 1005], ['gid', 1006]]) {
    write(`entry.add-${kind}`, 'POST', '/v7.0/user_namespace_maps/112/entries', 'entry', { kind, vps_id: 42, ns_id: 10, count: 1 }, () => {
      const added = entry(id, kind, 42, 10, 1); entries[112].push(added); return ok({ entry: added });
    }, ['uid.edit']);
    routes.push({ id: `entry.delete-${kind}`, method: 'DELETE', path: `/v7.0/user_namespace_maps/112/entries/${id}`, body: {}, min: 1, max: 1, after: [`entry.add-${kind}`], response: () => { entries[112] = entries[112].filter((row) => row.id !== id); return { json: ok({}) }; } });
  }
  for (const [id, prefix] of [[113, 'Webui Temporary Browser Map'], [114, 'Webui Admin Temporary Browser Map']]) {
    write(`map.create-${id}`, 'POST', '/v7.0/user_namespace_maps', 'user_namespace_map', { user_namespace: 101, label: (value) => new RegExp(`^${prefix} [a-z0-9]+$`).test(value) }, (body) => { maps[id] = resourceRow(id, { label: body.label, user_namespace: namespace }); return ok({ user_namespace_map: maps[id] }); });
    routes.push({ id: `map.delete-${id}`, method: 'DELETE', path: `/v7.0/user_namespace_maps/${id}`, body: {}, min: 1, max: 1, after: [`map.create-${id}`], response: () => { delete maps[id]; return { json: ok({}) }; } });
  }
  write('admin.map.rename', 'PUT', '/v7.0/user_namespace_maps/114', 'user_namespace_map', { user_namespace: 101, label: (value) => /^Webui Admin Temporary Browser Map [a-z0-9]+ Renamed$/.test(value) }, (body) => { maps[114].label = body.label; return ok({ user_namespace_map: maps[114] }); }, ['map.create-114']);
  for (const [kind, id] of [['uid', 1007], ['gid', 1008]]) {
    write(`admin.entry.add-${kind}`, 'POST', '/v7.0/user_namespace_maps/114/entries', 'entry', { kind, vps_id: 42, ns_id: 20, count: 2 }, () => { const row = entry(id, kind, 42, 20, 2); entries[114].push(row); return ok({ entry: row }); }, ['admin.map.rename']);
    write(`admin.entry.edit-${kind}`, 'PUT', `/v7.0/user_namespace_maps/114/entries/${id}`, 'entry', { vps_id: 42, ns_id: 20, count: kind === 'uid' ? 3 : 2 }, (body) => { const row = entries[114].find((item) => item.id === id); row.count = Number(body.count); return ok({ entry: row }); }, ['admin.entry.add-gid']);
    routes.push({ id: `admin.entry.delete-${kind}`, method: 'DELETE', path: `/v7.0/user_namespace_maps/114/entries/${id}`, body: {}, min: 1, max: 1, after: [`admin.entry.edit-${kind}`], response: () => { entries[114] = entries[114].filter((row) => row.id !== id); return { json: ok({}) }; } });
  }
  const actions = { user: ['show'], user_namespace: ['index', 'show'], user_namespace_map: ['index', 'show', 'create', 'update', 'delete'], 'user_namespace_map.entry': ['index', 'create', 'update', 'delete'] };
  return { fixtures, state, routes, session: { faviconMax: 3, identities: Object.values(identity), userRows, actionsByRole: { user: actions, admin: actions } } };
}

module.exports = { userns };
