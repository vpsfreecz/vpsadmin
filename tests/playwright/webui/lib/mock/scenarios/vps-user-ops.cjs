const { consoleRoutes } = require('../console.cjs');
const { ok, resourceRow } = require('../http.cjs');
const { vpsFrame, createStep, powerStep } = require('./vps-lifecycle.cjs');

function vpsUserOps() {
  const f = vpsFrame([401, 402, 403, 405]);
  createStep(f, 401, 'webui-clone-src', { diskspace: 1024 });
  createStep(f, 403, 'webui-delete', { diskspace: 1024 });
  createStep(f, 405, 'webui-console-ops');
  f.write('clone', 'POST', '/v7.0/vpses/401/clone', 'vps', {
    hostname: (value) => /^webui-clone-copy-[a-z0-9-]+$/.test(value), dataset_plans: false, features: false, resources: false, stop: false, location: 22,
  }, (body) => {
    f.state.rows[402] = f.row(402, { hostname: body.hostname, node: f.node2, node_id: 23 });
    return ok({ vps: f.state.rows[402] }, { path_params: [402] });
  });
  f.write('swap', 'POST', '/v7.0/vpses/401/swap_with', 'vps', { vps: 402, hostname: (value) => value === false, resources: (value) => value === false }, () => {
    f.state.rows[401].node = f.node2; f.state.rows[401].node_id = 23;
    f.state.rows[402].node = f.node; f.state.rows[402].node_id = 13; return ok({ vps: {} });
  }, { after: ['clone'] });
  powerStep(f, 403, 'delete.stop', 'stop');
  f.write('delete', 'DELETE', '/v7.0/vpses/403', null, {}, () => { f.state.rows[403].object_state = 'soft_delete'; return ok({}); }, { after: ['delete.stop'] });
  f.write('console.password', 'POST', '/v7.0/vpses/405/passwd', 'vps', { type: 'simple' }, () => ok({ vps: { password: 'Abcd2345' } }));
  f.routes.push({ id: 'console.token', method: 'POST', path: '/v7.0/vpses/405/console_token', body: {}, min: 1, max: 12,
    response: { json: ok({ console_token: resourceRow('fixture-console-405', { token: 'fixture-console-405' }, [405]) }, { path_params: [405] }) } });
  f.write('console.boot', 'POST', '/v7.0/vpses/405/boot', 'vps', { os_template: 32, mount_root_dataset: '/mnt/webui-rescue' }, () => ok({}));
  for (const [step, action, force] of [['restart', 'restart', false], ['reset', 'restart', true], ['stop', 'stop', false], ['start', 'start', false], ['poweroff', 'stop', true]]) {
    powerStep(f, 405, `console.${step}`, action, force);
  }
  f.routes.push(...consoleRoutes({ vpsId: 405, password: 'Abcd2345', required: true }));
  for (const route of f.routes.filter((r) => /^console\.(restart|stop|start)$/.test(r.id))) route.body = (body) => { require('node:assert/strict').deepEqual(body, { vps: {} }); return true; };
  // Actual JS onDone is driven by an action-state HTTP receipt. These seven
  // authored two-response transitions cover the existing console feedback only.
  const receipts = ['console.password', 'console.boot', 'console.restart', 'console.reset', 'console.stop', 'console.start', 'console.poweroff'];
  for (const [index, routeId] of receipts.entries()) {
    const id = 5001 + index;
    const route = f.routes.find((item) => item.id === routeId);
    const respond = route.response;
    route.response = (request) => {
      const reply = respond(request);
      reply.json.response._meta.action_state_id = id;
      return reply;
    };
    const actionState = { id, label: routeId, status: true, current: 0, total: 1, unit: 'steps', finished: false, can_cancel: false };
    f.routes.push({ id: `receipt.${id}.show`, method: 'GET', path: `/v7.0/action_states/${id}`, min: 1, max: 1, after: [routeId], response: { json: ok({ action_state: actionState }) } });
    f.routes.push({ id: `receipt.${id}.poll`, method: 'GET', path: `/v7.0/action_states/${id}/poll`,
      query: { 'action_state[timeout]': '15', 'action_state[update_in]': '3', 'action_state[current]': '0', 'action_state[total]': '1', 'action_state[status]': 'true' },
      min: 1, max: 1, after: [`receipt.${id}.show`], response: { json: ok({ action_state: { ...actionState, current: 1, finished: true } }) } });
  }
  f.actions.action_state = ['show', 'poll'];
  const definition = f.definition();
  definition.session.faviconMax = 2;
  return definition;
}

module.exports = { vpsUserOps };
