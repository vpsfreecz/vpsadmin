const assert = require('node:assert/strict');
const { ok, resourceRow, wire } = require('../http.cjs');
const { vpsFrame, createStep, queryFields } = require('./vps-lifecycle.cjs');

function vpsAdminOps() {
  const f = vpsFrame([401, 402, 403, 404, 405, 406, 407, 408, 409, 410]);
  for (const [id, prefix, options] of [
    [401, 'webui-admin-chown', {}], [402, 'webui-admin-migrate', {}], [403, 'webui-admin-clone-src', {}],
    [405, 'webui-admin-swap-a', { start: true }], [406, 'webui-admin-swap-b', { start: true, node: 23, location: 22 }],
    [407, 'webui-admin-replace', {}], [409, 'webui-admin-delete-lazy', {}], [410, 'webui-admin-delete-hard', {}],
  ]) createStep(f, id, prefix, { admin: true, start: false, diskspace: 1024, ...options });
  // Only the authored migration crosses environments; node2 remains shared by
  // the existing create, clone, swap and replace operations.
  const migrationEnvironment = resourceRow(21, { ...f.node2.location.environment, id: 21, label: 'Fixture migration environment', domain: 'migration' });
  const migrationLocation = resourceRow(24, { ...f.node2.location, id: 24, label: 'Fixture migration location', domain: 'migration', environment: migrationEnvironment, environment_id: 21 });
  const migrationNode = resourceRow(25, { ...f.node2, id: 25, name: 'fixture-migration-node', domain_name: 'fixture-migration-node.example.test', fqdn: 'fixture-migration-node.example.test', location: migrationLocation, location_id: 24 });
  f.fixtures.cluster.nodes.migration = { id: 25, name: migrationNode.name, domainName: migrationNode.domain_name, locationId: 24, environmentId: 21 };
  const migrationAdmin = (request) => {
    const token = request.headers.authorization?.replace(/^Bearer /, '') || request.headers['x-haveapi-oauth2-token'];
    assert.equal(token, 'fixture-access-1');
    return true;
  };
  const nodeList = f.routes.find((route) => route.id === 'nodes');
  const nodeListResponse = nodeList.response;
  nodeList.response = (request) => {
    const reply = nodeListResponse(request);
    const token = request.headers.authorization?.replace(/^Bearer /, '') || request.headers['x-haveapi-oauth2-token'];
    if (token === 'fixture-access-1' && Object.keys(request.query).length === 1 && request.query['node[type]'] === 'node') {
      reply.json.response.nodes.push(wire(migrationNode));
      reply.json.response._meta.total_count += 1;
    }
    return reply;
  };
  f.read('migration.node', '/v7.0/nodes/25', () => ok({ node: migrationNode }), {
    min: 2, max: 2, query: { '_meta[includes]': 'location__environment' }, after: ['create-402'],
    match: (request) => { migrationAdmin(request); assert.equal(request.rawBody, ''); return !f.state.mutations.includes('migrate'); },
  });
  for (const role of ['public_access', 'private_access']) {
    f.read(`migration.ip-${role}`, '/v7.0/ip_addresses', () => ok({ ip_addresses: [] }), {
      min: 3, max: 3, after: ['migrate'], match: (request) => { migrationAdmin(request); assert.equal(request.rawBody, ''); return true; },
      query: { '_meta[includes]': 'user', 'ip_address[version]': '4', 'ip_address[assigned_to_interface]': 'false', 'ip_address[location]': '24', 'ip_address[network_enabled]': 'true', 'ip_address[limit]': '1', 'ip_address[role]': role },
    });
  }
  const originalResources = f.routes.find((route) => route.id === 'resources-2').response;
  f.read('migration.resources', '/v7.0/users/2/cluster_resources', (request) => {
    const rows = originalResources(request).json.response.cluster_resources.map((item) => resourceRow(item.id + 100, { ...item, id: item.id + 100, environment: migrationEnvironment }, [2, item.id + 100]));
    return ok({ cluster_resources: rows }, { total_count: rows.length });
  }, { min: 3, max: 3, after: ['migrate'], match: (request) => { migrationAdmin(request); assert.equal(request.rawBody, ''); return true; },
    query: { 'cluster_resource[environment]': '21', '_meta[includes]': 'environment,cluster_resource' },
  });
  f.write('owner.confirm', 'PUT', '/v7.0/vpses/401', 'vps', { user: 3 }, () => {
    f.state.rows[401].user = f.userRows[3]; f.state.rows[401].user_id = 3; return ok({ vps: f.state.rows[401] }, { path_params: [401] });
  });
  f.write('migrate', 'POST', '/v7.0/vpses/402/migrate', 'vps', {
    node: 25, cleanup_data: false, maintenance_window: false, no_start: true, reason: 'Webui admin migrate coverage', replace_ip_addresses: true, send_mail: false, skip_start: true, transfer_ip_addresses: true,
    rsync: (value) => value === false, mounts_to_exports: (value) => value === false,
  }, () => { Object.assign(f.state.rows[402], { node: migrationNode, node_id: 25, is_running: false }); return ok({ vps: {} }); }, { after: ['migration.node'], match: migrationAdmin });
  f.write('clone', 'POST', '/v7.0/vpses/403/clone', 'vps', {
    hostname: (value) => /^webui-admin-clone-copy-[a-z0-9-]+$/.test(value), user: 3, node: 23, dataset_plans: false, features: false, resources: false, stop: false,
  }, (body) => { f.state.rows[404] = f.row(404, { hostname: body.hostname, user: f.userRows[3], user_id: 3, node: f.node2, node_id: 23, is_running: false }); return ok({ vps: f.state.rows[404] }, { path_params: [404] }); });
  f.write('swap', 'POST', '/v7.0/vpses/405/swap_with', 'vps', { vps: 406, resources: true, hostname: true, expirations: true }, () => {
    const primary = f.state.rows[405]; const secondary = f.state.rows[406];
    [primary.hostname, secondary.hostname] = [secondary.hostname, primary.hostname];
    Object.assign(primary, { node: f.node2, node_id: 23 }); Object.assign(secondary, { node: f.node, node_id: 13 }); return ok({ vps: {} });
  });
  f.write('replace', 'POST', '/v7.0/vpses/407/replace', 'vps', {
    node: 23, expiration_date: (value) => /^\d{4}-\d{2}-\d{2}(T| )00:00:00/.test(value), preserve_backups: false, preserve_backup_history: false, start: true, reason: 'Webui admin replace coverage',
  }, (body) => { f.state.rows[407].object_state = 'soft_delete'; f.state.rows[408] = f.row(408, { hostname: f.state.rows[407].hostname, node: f.node2, node_id: 23, expiration_date: body.expiration_date }); return ok({ vps: f.state.rows[408] }, { path_params: [408] }); });
  for (const [id, lazy] of [[409, true], [410, false]]) f.write(`delete.${id}`, 'DELETE', `/v7.0/vpses/${id}`, 'vps', { lazy }, () => { f.state.rows[id].object_state = lazy ? 'soft_delete' : 'hard_delete'; return ok({}); });
  f.read('swap.addresses', '/v7.0/ip_addresses', () => ok({ ip_addresses: [] }), { query: queryFields('ip_address', { vps: [405, 406] }, ['network_interface,host_ip_address']) });
  // These two preference changes belong only to the authored admin swap
  // preview. Bootstrap continues to use the unchanged shared language routes.
  for (const [locale, languageId, after] of [
    ['cs', 2, ['create-405', 'create-406']],
    ['en', 1, ['locale.cs.update']],
  ]) {
    const headers = { authorization: 'Bearer fixture-access-1', 'accept-language': locale };
    const reply = () => ({ json: wire(ok({ user: f.userRows[1] }, { path_params: [1] })) });
    f.routes.push({ id: `locale.${locale}.show`, method: 'GET', path: '/v7.0/users/1',
      query: {}, body: null, headers, min: 1, max: 1, after,
      match: (request) => request.rawBody === '', response: reply });
    f.routes.push({ id: `locale.${locale}.update`, method: 'PUT', path: '/v7.0/users/1',
      query: {}, body: { user: { language: languageId } },
      headers: { ...headers, 'content-type': (value) => typeof value === 'string' && value.split(';')[0] === 'application/json' },
      min: 1, max: 1, after: [`locale.${locale}.show`],
      response: () => {
        f.userRows[1].language = resourceRow(languageId, { code: locale, label: locale === 'cs' ? 'Česky' : 'English' });
        return reply();
      } });
  }
  f.routes.find((route) => route.id === 'vps.list').min = 0;
  const definition = f.definition();
  definition.session.actionsByRole.admin = {
    ...definition.session.actionsByRole.admin,
    language: [...(definition.session.actionsByRole.admin.language || ['show']), 'index'],
    user: [...definition.session.actionsByRole.admin.user, 'update'],
  };
  definition.session.faviconMax = 6;
  return definition;
}

module.exports = { vpsAdminOps };
