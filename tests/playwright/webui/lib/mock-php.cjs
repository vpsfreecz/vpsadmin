const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createFixtureServer } = require('./mock-api.cjs');
const { withSession } = require('./mock/session.cjs');
const { accounts, apiUser } = require('./mock/accounts.cjs');
const { ok, failure } = require('./mock/http.cjs');

// Explicit, short-lived component command, separate from the network-free unit
// checks. The caller registers its lifecycle before invoking it. Listen on an
// OS-assigned loopback port and always close after the one PHP subprocess.
async function main() {
  const identity = accounts().user;
  const row = apiUser(identity);
  const token = crypto.randomBytes(32).toString('hex');
  const server = createFixtureServer({ controlToken: token, scenarios: {
    component: () => withSession({ fixtures: {}, session: {
      identities: [identity], userRows: { 2: row }, actionsByRole: { user: { user: ['index', 'show', 'update'] } },
    }, routes: [
      { id: 'users', method: 'GET', path: '/v7.0/users', query: { 'user[limit]': '1', '_meta[count]': 'true' }, headers: { authorization: 'Bearer fixture-access-2' }, response: { json: ok({ users: [row] }, { total_count: 1 }) } },
      { id: 'update', method: 'PUT', path: '/v7.0/users/2', body: { user: { full_name: 'Fixture updated' } }, headers: { authorization: 'Bearer fixture-access-2' }, response: () => { row.full_name = 'Fixture updated'; return { json: ok({ user: row }, { path_params: [row.id] }) }; } },
      { id: 'readback', method: 'GET', path: '/v7.0/users/2', after: ['update'], response: { json: ok({ user: row }, { path_params: [row.id] }) } },
      { id: 'rejection', method: 'PUT', path: '/v7.0/users/2', after: ['readback'], body: { user: { full_name: 'Rejected fixture' } }, response: { status: 422, json: failure('Fixture rejection', { full_name: ['is rejected by this scenario'] }) } },
    ] }),
  } });
  let child;
  const interrupted = () => { child?.kill('SIGTERM'); server.close(); };
  process.once('SIGINT', interrupted);
  process.once('SIGTERM', interrupted);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const control = async (operation, body) => {
      const response = await fetch(`${origin}/__fixture/${operation}`, { method: 'POST', headers: { 'x-fixture-control': token, 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
      const result = await response.json();
      assert.ok(response.ok, JSON.stringify(result));
      return result;
    };
    await control('begin', { scenario: 'component' });
    const preflight = await fetch(`${origin}/v7.0/users/2`, { method: 'OPTIONS', headers: {
      origin: 'http://webui.vpsadmin.test', 'access-control-request-method': 'PUT',
      'access-control-request-headers': 'content-type,x-haveapi-oauth2-token',
    } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://webui.vpsadmin.test');
    child = spawn(process.env.PHP_BIN || 'php', [path.resolve(__dirname, '../../../php/webui-fixture.php'), process.argv[2], origin], { stdio: ['ignore', 'inherit', 'inherit'] });
    const [status, signal] = await once(child, 'exit');
    // Even on a PHP exception, report every fixture request mismatch first.
    await control('verify');
    await control('reset');
    assert.equal(signal, null);
    assert.equal(status, 0, 'Packaged PHP component failed');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    process.removeListener('SIGINT', interrupted);
    process.removeListener('SIGTERM', interrupted);
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
