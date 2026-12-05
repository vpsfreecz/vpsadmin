const { ok, failure } = require('../http.cjs');
const { vpsFrame, createStep, powerStep } = require('./vps-lifecycle.cjs');

function vpsAdminCore() {
  const f = vpsFrame([401, 402]);
  createStep(f, 401, 'webui-admin-saved', { admin: true, userData: 'saved', diskspace: 1024, info: 'Webui admin create saved user data' });
  createStep(f, 402, 'webui-admin-custom', { admin: true, start: false, diskspace: 1024, info: 'Webui admin create custom user data', userData: "#!/bin/sh\r\nprintf 'webui admin custom create\\n' > /root/webui-admin-create.txt\r\n" });
  for (const [step, id, action, force] of [
    ['list.restart', 401, 'restart', false], ['list.stop', 401, 'stop', false], ['list.start', 402, 'start', false],
    ['list.rejected', 402, 'stop', false],
    ['detail.stop', 402, 'stop', false], ['detail.start', 402, 'start', false], ['detail.restart', 402, 'restart', false],
    ['detail.reset', 402, 'restart', true], ['detail.poweroff', 402, 'stop', true], ['detail.final-start', 402, 'start', false],
  ]) {
    if (step === 'list.rejected') {
      f.write(step, 'POST', '/v7.0/vpses/402/stop', 'vps', { force: false }, () => failure('Fixture power rejection'), { after: ['list.start'] });
    } else powerStep(f, id, step, action, force);
  }
  for (const [step, lock, rejected, after] of [
    ['lock.rejected', true, true, 'list.rejected'], ['lock', true, false, 'lock.rejected'],
    ['unlock.rejected', false, true, 'lock'], ['unlock', false, false, 'unlock.rejected'],
  ]) {
    f.write(step, 'POST', '/v7.0/vpses/401/set_maintenance', 'vps', lock ? { lock, reason: 'List maintenance reason' } : { lock }, () => {
      if (rejected) return failure(`Fixture ${lock ? 'lock' : 'unlock'} rejection`);
      Object.assign(f.state.rows[401], { maintenance_lock: lock ? 'lock' : 'no', maintenance_lock_reason: lock ? 'List maintenance reason' : '' });
      return ok({});
    }, { after: [after] });
  }
  for (const rejected of [true, false]) {
    f.write(rejected ? 'migrate.rejected' : 'migrate', 'POST', '/v7.0/vpses/401/migrate', 'vps', {
      node: 13, replace_ip_addresses: false, transfer_ip_addresses: false, maintenance_window: false,
      rsync: false, mounts_to_exports: false, cleanup_data: true, no_start: false, skip_start: false, send_mail: true,
      reason: 'List migration reason',
    }, () => rejected ? failure('Fixture migration rejection') : ok({}), { after: [rejected ? 'unlock' : 'migrate.rejected'] });
    f.write(rejected ? 'delete.rejected' : 'delete', 'DELETE', '/v7.0/vpses/401', 'vps', { lazy: false }, () => {
      if (rejected) return failure('Fixture deletion rejection');
      f.state.rows[401].object_state = 'hard_delete';
      return ok({});
    }, { after: [rejected ? 'migrate' : 'delete.rejected'] });
  }
  const update = (step, expected, effect) => f.write(step, 'PUT', '/v7.0/vpses/402', 'vps', expected, (body) => {
    effect(body, f.state.rows[402]); return ok({ vps: f.state.rows[402] }, { path_params: [402] });
  });
  update('resources', { cpu: 1, memory: 1024, swap: 0, cpu_limit: 75, change_reason: 'Webui admin resource form coverage', admin_override: true, admin_lock_type: 'no_lock' }, (body, row) => { row.cpu_limit = Number(body.cpu_limit); });
  f.write('interface', 'PUT', '/v7.0/network_interfaces/3402', 'network_interface', { name: 'eth0', max_tx: 8 * 1024 * 1024, max_rx: 16 * 1024 * 1024, enable: true }, (body) => {
    Object.assign(f.state.netifs[402], body); return ok({ network_interface: f.state.netifs[402] }, { path_params: [3402] });
  });
  update('network.disable', { enable_network: false, change_reason: 'Webui admin disable network coverage' }, (_, row) => { row.enable_network = false; });
  update('network.enable', { enable_network: true }, (_, row) => { row.enable_network = true; });
  update('autostart', { autostart_priority: 321 }, (_, row) => { row.autostart_priority = 321; });
  update('map-mode', { map_mode: 'zfs' }, (_, row) => { row.map_mode = 'zfs'; });
  update('lifetime', { object_state: 'active', expiration_date: (value) => /^\d{4}-\d{2}-\d{2}(T| )00:00:00/.test(value), change_reason: 'Webui admin lifetime form coverage' }, (body, row) => { row.expiration_date = body.expiration_date; });
  const stateLog = f.routes.find((route) => route.id === 'vps.logs-402');
  const legacyStateLogQuery = stateLog.query;
  stateLog.query = (query) => {
    if (Object.keys(query).length === 1 && query['_meta[includes]'] === 'user') return true;
    return legacyStateLogQuery(query);
  };
  stateLog.match = (request) => {
    if (request.query['_meta[includes]'] === 'user') {
      return request.headers.authorization === 'Bearer fixture-access-1' && request.rawBody === '';
    }
    return true;
  };
  const definition = f.definition();
  definition.session.actionsByRole.admin.vps.push('set_maintenance');
  definition.session.faviconMax = 4;
  return definition;
}

module.exports = { vpsAdminCore };
