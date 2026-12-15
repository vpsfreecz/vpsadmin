const assert = require('node:assert/strict');
const { consoleRoutes } = require('../console.cjs');
const { failure, ok, resourceRow } = require('../http.cjs');
const { vpsFrame, createStep, powerStep, queryFields, wire } = require('./vps-lifecycle.cjs');

function vpsUserCore() {
  const f = vpsFrame([401, 402, 403]);
  createStep(f, 401, 'webui-saved', { userData: 'saved' });
  createStep(f, 402, 'webui-custom', { userData: "#!/bin/sh\r\nprintf 'webui custom create\\n' > /root/webui-custom-create.txt\r\n" });
  createStep(f, 403, 'webui-reinstall');
  for (const [step, id, action, force] of [
    ['list.restart', 401, 'restart', false], ['list.stop', 401, 'stop', false], ['list.start', 401, 'start', false],
    ['detail.reset', 402, 'restart', true], ['detail.poweroff', 402, 'stop', true], ['detail.start', 402, 'start', false],
  ]) powerStep(f, id, step, action, force);
  const update = (step, expected, apply) => f.write(step, 'PUT', '/v7.0/vpses/402', 'vps', expected, (body) => {
    apply(body, f.state.rows[402]); return ok({ vps: f.state.rows[402] }, { path_params: [402] });
  });
  const managedResolver = f.row(402).dns_resolver;
  update('resolver.manual', { dns_resolver: null }, (_, row) => { row.dns_resolver = null; row.dns_resolver_id = null; });
  update('resolver.managed', { dns_resolver: 33 }, (_, row) => { row.dns_resolver = managedResolver; row.dns_resolver_id = managedResolver.id; });
  update('hostname.manual', { manage_hostname: false }, (_, row) => { row.manage_hostname = false; });
  f.write('netif.rename', 'PUT', '/v7.0/network_interfaces/3402', 'network_interface', { name: (value) => /^ethuc[a-z0-9]{6}$/.test(value) }, (body) => {
    f.state.netifs[402].name = body.name; return ok({ network_interface: f.state.netifs[402] }, { path_params: [3402] });
  });
  update('resources', { cpu: 2, memory: 1536, swap: 0 }, (body, row) => Object.assign(row, body));
  f.write('features', 'POST', '/v7.0/vpses/402/features/update_all', 'feature', { lxc: false }, () => ok({}));
  update('start-menu', { start_menu_timeout: 7 }, (_, row) => { row.start_menu_timeout = 7; });
  update('cgroup', { cgroup_version: 'cgroup_any' }, () => {});
  update('admin-modifications.off', { allow_admin_modifications: false }, (_, row) => { row.allow_admin_modifications = false; });
  update('admin-modifications.on', { allow_admin_modifications: true }, (_, row) => { row.allow_admin_modifications = true; });
  update('namespace-map', { user_namespace_map: 112 }, (_, row) => { row.user_namespace_map_id = 112; row.user_namespace_map = f.maps[1]; });
  f.write('windows.unified', 'PUT', '/v7.0/vpses/402/maintenance_windows', 'maintenance_window', { is_open: true, opens_at: 60, closes_at: 180 }, () => {
    for (const row of f.state.windows[402]) Object.assign(row, { is_open: true, opens_at: 60, closes_at: 180 }); return ok({});
  });
  for (let day = 0; day < 7; day += 1) {
    f.write(`windows.day-${day}`, 'PUT', `/v7.0/vpses/402/maintenance_windows/${day}`, 'maintenance_window', { is_open: true, opens_at: day === 0 ? 120 : 60, closes_at: day === 0 ? 240 : 180 }, (body) => { Object.assign(f.state.windows[402][day], body); return ok({}); }, { after: ['windows.unified'] });
  }
  f.write('console.token', 'POST', '/v7.0/vpses/402/console_token', null, {}, () => ok({ console_token: resourceRow('fixture-console-402', { token: 'fixture-console-402' }, [402]) }, { path_params: [402] }));
  f.write('reinstall.clean', 'POST', '/v7.0/vpses/403/reinstall', 'vps', { os_template: 32 }, () => { f.state.rows[403].os_template = f.reinstall; f.state.rows[403].os_template_id = 32; return ok({ vps: {} }); });
  f.write('reinstall.custom', 'POST', '/v7.0/vpses/403/reinstall', 'vps', { os_template: 31, user_data_format: 'script', user_data_content: "#!/bin/sh\r\nprintf 'webui reinstall custom\\n' > /root/webui-reinstall-custom.txt\r\n" }, () => { f.state.rows[403].os_template = f.primary; f.state.rows[403].os_template_id = 31; return ok({ vps: {} }); }, { after: ['reinstall.clean'] });
  f.write('distribution', 'PUT', '/v7.0/vpses/403', 'vps', { os_template: 32 }, () => { f.state.rows[403].os_template = f.reinstall; f.state.rows[403].os_template_id = 32; return ok({ vps: f.state.rows[403] }, { path_params: [403] }); });
  for (const enabled of [true, false]) f.write(`auto-update.${enabled}`, 'PUT', '/v7.0/vpses/403', 'vps', { enable_os_template_auto_update: enabled }, () => { f.state.rows[403].enable_os_template_auto_update = enabled; return ok({ vps: f.state.rows[403] }, { path_params: [403] }); });
  f.write('rescue.boot', 'POST', '/v7.0/vpses/403/boot', 'vps', { os_template: 31 }, () => ok({ vps: {} }));

  // One authored IPv4 route/host-address cycle. No IPv6 option or unrelated
  // allocator is supplied; API ownership and physical routes are tested outside.
  f.state.routeAttached = false; f.state.hostAttached = false;
  const network = resourceRow(801, { address: '198.51.100.0', prefix: 24, ip_version: 4, role: 'public_access', purpose: 'vps' });
  const ip = resourceRow(901, { addr: '198.51.100.81', ip_addr: '198.51.100.81', prefix: 32, size: 1, network, network_id: 801, version: 4 });
  const host = resourceRow(902, { addr: ip.addr, ip_addr: ip.addr, ip_address: ip, ip_address_id: 901, network_interface_id: 3402, order: 0 });
  f.routes.splice(f.routes.findIndex((r) => r.id === 'ip-addresses'), 1);
  const routeQuery = queryFields('ip_address', { network_interface: [3402], order: ['interface'], vps: [402], version: [4], assigned_to_interface: ['false', 0], network_enabled: ['true', 1], limit: [1, 25], ip_version: [4], role: ['public_access', 'private_access'], assigned: ['false', 'true'], user: [2], location: [12], purpose: ['vps'] }, ['network', 'user', 'network_interface']);
  f.read('route.list', '/v7.0/ip_addresses', (request) => ok({ ip_addresses: ['3401', '3403'].includes(request.query['ip_address[network_interface]']) || request.query['ip_address[role]'] === 'private_access' ? [] : !request.query['ip_address[network_interface]'] ? [ip] : f.state.routeAttached ? [ip] : [] }), { query: (query) => {
    if (['3401', '3403'].includes(query['ip_address[network_interface]'])) {
      assert.deepEqual(query, { 'ip_address[network_interface]': query['ip_address[network_interface]'], 'ip_address[order]': 'interface', '_meta[includes]': 'network' });
      return true;
    }
    return routeQuery(query);
  } });
  f.read('netif.show', '/v7.0/network_interfaces/3402', () => ok({ network_interface: f.state.netifs[402] }, { path_params: [3402] }));
  const hostRead = f.routes.find((route) => route.id === 'host-addresses');
  // 4 * (70 + 15 * 122) + 1: finite envelope of the existing detail polls.
  hostRead.max = 7601;
  const hostQuery = queryFields('host_ip_address', { order: ['interface'], vps: [401, 402, 403], network_interface: [3402], ip_address: [901], ip_version: [4], version: [4], limit: [25], role: ['public_access', 'private_access'], assigned: ['true', 'false'], user: [2], location: [12], purpose: ['vps'] }, ['ip_address__network', 'ip_address', 'ip_address__network,ip_address__network_interface']);
  hostRead.query = (query) => {
    if (['3401', '3403'].includes(query['host_ip_address[network_interface]'])) {
      if (query['host_ip_address[assigned]'] === 'false') {
        assert.ok(['public_access', 'private_access'].includes(query['host_ip_address[role]']));
        assert.deepEqual(query, { 'host_ip_address[network_interface]': query['host_ip_address[network_interface]'], 'host_ip_address[version]': '4', 'host_ip_address[assigned]': 'false', 'host_ip_address[limit]': '25', 'host_ip_address[role]': query['host_ip_address[role]'], '_meta[includes]': 'ip_address' });
      } else {
        assert.deepEqual(query, { 'host_ip_address[network_interface]': query['host_ip_address[network_interface]'], 'host_ip_address[assigned]': 'true', 'host_ip_address[order]': 'interface', '_meta[includes]': 'ip_address__network' });
      }
      return true;
    }
    return hostQuery(query);
  };
  hostRead.response = (request) => ({ json: wire(ok({ host_ip_addresses: ['3401', '3403'].includes(request.query['host_ip_address[network_interface]']) || request.query['host_ip_address[role]'] === 'private_access' ? [] : request.query['host_ip_address[assigned]'] === 'false' || request.query['host_ip_address[ip_address]'] ? [host] : f.state.hostAttached ? [host] : [] })) });
  f.write('route.add', 'POST', '/v7.0/ip_addresses/901/assign', 'ip_address', { network_interface: 3402 }, () => { f.state.routeAttached = true; return ok({}); });
  f.write('host.add', 'POST', '/v7.0/host_ip_addresses/902/assign', null, {}, () => { f.state.hostAttached = true; return ok({}); }, { after: ['route.add'] });
  f.write('host.remove', 'POST', '/v7.0/host_ip_addresses/902/free', null, {}, () => { f.state.hostAttached = false; return ok({}); }, { after: ['host.add'] });
  f.write('route.remove', 'POST', '/v7.0/ip_addresses/901/free', null, {}, () => { f.state.routeAttached = false; return ok({}); }, { after: ['host.remove'] });
  Object.assign(f.actions, { ip_address: ['index', 'assign', 'free'], host_ip_address: ['index', 'assign', 'free'] });
  f.actions.network_interface.push('show');
  f.routes.push(...consoleRoutes({ vpsId: 402, required: true }));
  f.routes.find((route) => route.id === 'console.402.feed').min = 0;
  for (const [locale, languageId, previousId, after] of [
    ['cs', 2, 1, ['create-402']],
    ['en', 1, 2, ['locale.cs.update']],
  ]) {
    f.routes.push({ id: `locale.${locale}.update`, method: 'PUT', path: '/v7.0/users/2',
      query: {}, body: { user: { language: languageId } }, min: 1, max: 1, after,
      headers: { authorization: 'Bearer fixture-access-2', 'accept-language': locale,
        'content-type': (value) => typeof value === 'string' && value.split(';')[0] === 'application/json' },
      match: () => f.userRows[2].language.id === previousId,
      response: () => {
        f.userRows[2].language = resourceRow(languageId, { code: locale, label: locale === 'cs' ? 'Česky' : 'English' });
        return { json: wire(ok({ user: f.userRows[2] }, { path_params: [2] })) };
      } });
  }

  const storageRefusal = {
    hostname: 'webui-storage-refusal',
    diskspace: 327680,
    message: 'Pro VPS se nepodařilo přidělit požadované místo na disku. '
      + 'Zkus zadat menší velikost disku nebo vybrat jinou dostupnou lokaci. '
      + 'Pokud ani jedna možnost nepřipadá v úvahu, obrať se na podporu.',
  };
  f.fixtures.vps.storageRefusal = storageRefusal;
  f.write('create.storage-refusal', 'POST', '/v7.0/vpses', 'vps', {
    ...f.fixtures.vps.resources,
    hostname: storageRefusal.hostname,
    diskspace: storageRefusal.diskspace,
    os_template: f.fixtures.osTemplates.primary.id,
    location: f.fixtures.location.id,
    user_namespace_map: f.fixtures.user.userNamespaceMap.id,
  }, () => failure(storageRefusal.message), {
    after: ['locale.cs.update'],
    query: {},
    headers: {
      authorization: 'Bearer fixture-access-2',
      'accept-language': 'cs',
      'content-type': (value) => typeof value === 'string' && value.split(';')[0] === 'application/json',
    },
  });

  const definition = f.definition();
  definition.session.actionsByRole.user = {
    ...definition.session.actionsByRole.user,
    ip_address: [...definition.session.actionsByRole.user.ip_address, 'show'],
    network: ['show'],
    language: [...(definition.session.actionsByRole.user.language || ['show']), 'index'],
    user: [...definition.session.actionsByRole.user.user, 'update'],
  };
  definition.session.faviconMax = 4;
  return definition;
}

module.exports = { vpsUserCore };
