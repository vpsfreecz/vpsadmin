const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Scenario } = require('./mock-api.cjs');
const { accounts, apiUser } = require('./mock/accounts.cjs');
const { withSession } = require('./mock/session.cjs');
const { metadata } = require('./mock/metadata.cjs');
const { ok, failure } = require('./mock/http.cjs');

function request(method, url, body, headers = {}) {
  return { method, url, rawBody: body === undefined ? '' : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } };
}

test('API envelopes are data inside an explicit numeric HTTP transport response', () => {
  assert.deepEqual(ok({ users: [] }), { version: '2.0', status: true, response: { users: [], _meta: {} } });
  assert.equal(failure('denied').status, false);
  assert.deepEqual({ status: 403, json: failure('denied') }.json.response, null);
});

test('controller state is an authenticated read and never verifies or resets the journey', async () => {
  const fs = require('node:fs');
  const { MockController } = require('./mock-controller.cjs');
  const original = fs.readFileSync;
  fs.readFileSync = () => 'private-controller-only-token-value';
  const prior = process.env.VPSADMIN_FIXTURE_TOKEN_FILE;
  process.env.VPSADMIN_FIXTURE_TOKEN_FILE = 'unused-in-memory';
  try {
    const controller = new MockController({ get: async (url, options) => {
      assert.match(url, /\/__fixture\/state$/);
      assert.equal(options.headers['x-fixture-control'], 'private-controller-only-token-value');
      return { ok: () => true, json: async () => ({ counts: { update: 1 }, state: { name: 'after' } }) };
    } });
    assert.deepEqual(await controller.state(), { counts: { update: 1 }, state: { name: 'after' } });
  } finally {
    fs.readFileSync = original;
    if (prior === undefined) delete process.env.VPSADMIN_FIXTURE_TOKEN_FILE;
    else process.env.VPSADMIN_FIXTURE_TOKEN_FILE = prior;
  }
});

test('captured role projection rejects missing actions instead of inventing permissions', () => {
  const projected = metadata({ role: 'user', actions: { user: ['current'], system_config: ['index'] } });
  assert.deepEqual(Object.keys(projected.response.resources).sort(), ['system_config', 'user']);
  assert.deepEqual(Object.keys(projected.response.resources.user.actions), ['current']);
  assert.throws(() => metadata({ role: 'user', actions: { cluster: ['search'] } }), /has no cluster#search/);
});

test('source projection preserves changed consumed parameters, types and defaults', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-projection-'));
  try {
    const action = { path: '/v7.0/users', input: { parameters: { limit: { type: 'Integer', default: 25, required: false } } } };
    const source = { status: true, version: '2.0', response: { resources: { user: { actions: { index: action }, resources: {} } } } };
    const write = () => fs.writeFileSync(path.join(directory, 'user.en.json'), JSON.stringify(source));
    write();
    const project = () => metadata({ role: 'user', actions: { user: ['index'] }, directory }).response.resources.user.actions.index;
    assert.deepEqual(project(), action);
    action.input.parameters.limit = { type: 'String', default: 'current', required: true, choices: ['current', 'other'] };
    action.input.parameters.new_field = { type: 'Boolean', default: false };
    write();
    assert.deepEqual(project(), action);
    delete source.response.resources.user.actions.index;
    write();
    assert.throws(project, /user\/en metadata has no user#index/);
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
});

test('fresh generation comparison permits only the named random spec signing key value', () => {
  const { semanticConfiguration } = require('./project-metadata.cjs');
  const source = { response: { system_configs: [
    { category: 'core', name: 'transaction_key', type: 'Text', value: 'random-first', localized_value: null },
    { category: 'core', name: 'document_title', value: 'vpsAdmin' },
  ] } };
  const next = structuredClone(source);
  next.response.system_configs[0].value = 'random-second';
  assert.deepEqual(semanticConfiguration(source), semanticConfiguration(next));
  assert.equal(source.response.system_configs[0].value, 'random-first');
  for (const change of [
    (rows) => { rows[0].type = 'String'; },
    (rows) => { rows[0].localized_value = 'changed'; },
    (rows) => { rows[1].value = 'changed'; },
  ]) {
    const changed = structuredClone(next);
    change(changed.response.system_configs);
    assert.notDeepEqual(semanticConfiguration(source), semanticConfiguration(changed));
  }
  next.response.system_configs[0].value = null;
  assert.throws(() => semanticConfiguration(next));
});

test('shared PHP session reads authored row references and emits valid transport envelopes', async () => {
  const identities = accounts();
  const row = apiUser(identities.user);
  const scenario = new Scenario('session-row', withSession({
    fixtures: identities,
    routes: [],
    session: { identities: Object.values(identities), userRows: { 2: row }, actionsByRole: { user: {}, admin: { cluster: ['search'] } } },
  }));
  const description = await scenario.dispatch(request('OPTIONS', '/v7.0/'));
  assert.equal(description.status, 200);
  assert.equal(description.json.status, true);
  const config = await scenario.dispatch(request('GET', '/v7.0/system_configs'));
  assert.equal(config.json.response.system_configs.find((option) => option.name === 'document_title').value, 'vpsAdmin');
  row.time_zone = 'Europe/Prague';
  const current = await scenario.dispatch(request('GET', '/v7.0/users/current', undefined, { authorization: 'Bearer fixture-access-2' }));
  assert.equal(current.status, 200);
  assert.equal(current.json.response.user.time_zone, 'Europe/Prague');
  const cluster = await scenario.dispatch(request('GET', '/v7.0/cluster', undefined, { authorization: 'Bearer fixture-access-2' }));
  assert.equal(cluster.status, 200);
  assert.equal(cluster.json.response.cluster.maintenance_lock, false);
  assert.equal(scenario.result().ok, true);

  const dynamicState = { maintenance: false };
  let evaluations = 0;
  const definition = (maintenanceLock) => ({
    routes: [], state: dynamicState,
    session: { identities: Object.values(identities), maintenanceLock },
  });
  const callback = () => { evaluations += 1; return dynamicState.maintenance; };
  const dynamic = new Scenario('session-maintenance', withSession(definition(callback)));
  assert.equal(evaluations, 0, 'Readback must remain lazy');
  const clusterRoutes = dynamic.routes.filter((route) => route.id === 'session.cluster');
  assert.equal(clusterRoutes.length, 1);
  const dynamicRoute = clusterRoutes[0];
  assert.equal(dynamicRoute.min, 0);
  assert.equal(dynamicRoute.max, 400);
  assert.equal(dynamic.routes.findIndex((route) => route.id === 'session.cluster'), scenario.routes.findIndex((route) => route.id === 'session.cluster'));
  const adminHeader = { authorization: 'Bearer fixture-access-1' };
  for (const invalid of [
    request('GET', '/v7.0/cluster'),
    request('GET', '/v7.0/cluster', undefined, { authorization: 'Bearer undeclared' }),
    request('GET', '/v7.0/cluster?unexpected=1', undefined, adminHeader),
    request('GET', '/v7.0/cluster', {}, adminHeader),
  ]) {
    const before = structuredClone(dynamic.state);
    assert.equal((await dynamic.dispatch(invalid)).status, 599);
    assert.equal(evaluations, 0, 'Rejected requests must not evaluate readback');
    assert.equal(dynamicRoute.count, 0);
    assert.deepEqual(dynamic.state, before);
  }
  for (const [index, value] of [false, true, false].entries()) {
    dynamicState.maintenance = value;
    const reply = await dynamic.dispatch(request('GET', '/v7.0/cluster', undefined, adminHeader));
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.json, ok({ cluster: { maintenance_lock: value, maintenance_lock_reason: null } }));
    assert.equal(typeof reply.json.response.cluster.maintenance_lock, 'boolean');
    assert.equal(evaluations, index + 1);
    assert.equal(dynamicRoute.count, index + 1);
    const isolated = await scenario.dispatch(request('GET', '/v7.0/cluster', undefined, adminHeader));
    assert.equal(isolated.json.response.cluster.maintenance_lock, false);
    assert.equal(typeof scenario.routes.find((route) => route.id === 'session.cluster').response, 'object');
  }
  dynamicRoute.count = dynamicRoute.max;
  assert.equal((await dynamic.dispatch(request('GET', '/v7.0/cluster', undefined, adminHeader))).status, 599);
  assert.equal(evaluations, 3, 'Maximum validation must precede callback evaluation');
  assert.equal(dynamicRoute.count, 400);
  assert.deepEqual(dynamicState, { maintenance: false });
  assert.throws(() => withSession(definition(true)), /maintenanceLock must be a function/);
  const invalidType = new Scenario('session-maintenance-type', withSession(definition(() => 'true')));
  const invalidReply = await invalidType.dispatch(request('GET', '/v7.0/cluster', undefined, adminHeader));
  assert.equal(invalidReply.status, 599);
  assert.equal(invalidType.result().counts['session.cluster'], 1, 'Selected response failures retain normal accepted-count semantics');
  assert.equal(invalidType.result().rejected, 1);
  assert.equal(invalidType.result().rejectionDetails[0].category, 'response');
  assert.deepEqual(invalidType.state, { maintenance: false });
  assert.equal(scenario.result().ok, true);
});

test('synthetic issuer uses actual rendered HTML and only declared identity hand-offs', async () => {
  const identities = accounts();
  const scenario = new Scenario('issuer', withSession({ fixtures: identities, routes: [], session: { identities: Object.values(identities), actionsByRole: { user: {}, admin: {} } } }));
  await scenario.dispatch(request('OPTIONS', '/v7.0/'));
  await scenario.dispatch(request('GET', '/v7.0/system_configs'));
  const query = new URLSearchParams({ client_id: 'vpsadmin-webui-test', redirect_uri: 'http://webui.vpsadmin.test/?page=login&action=callback', response_type: 'code', scope: 'all', state: 'a'.repeat(32), code_challenge: 'b'.repeat(43), code_challenge_method: 'S256' });
  const page = await scenario.dispatch(request('GET', `/_auth/oauth2/authorize?${query}`));
  assert.equal(page.status, 200);
  assert.match(page.body, /function togglePasswords\(\)/);
  assert.ok(page.body.includes('a'.repeat(32)));
  const credentials = await scenario.dispatch(request('POST', '/_auth/oauth2/authorize', { ...Object.fromEntries(query), user: identities.user.username, password: identities.user.password }));
  assert.equal(credentials.status, 302);
  assert.match(credentials.headers.location, /code=fixture-code-2&state=/);
  const token = await scenario.dispatch(request('POST', '/_auth/oauth2/token', { grant_type: 'authorization_code', code: 'fixture-code-2', code_verifier: 'c'.repeat(43), client_id: 'vpsadmin-webui-test', client_secret: 'synthetic-fixture-client', redirect_uri: 'http://webui.vpsadmin.test/?page=login&action=callback' }));
  assert.equal(token.json.access_token, 'fixture-access-2');
  assert.equal(scenario.result().ok, true);
});


test('anonymous callback metadata includes only the real current-user bootstrap actions', () => {
  const { anonymousActions } = require('./mock/session.cjs');
  assert.deepEqual(anonymousActions, { system_config: ['index'], user: ['current'], language: ['index', 'show'] });
  const projected = metadata({ role: 'anonymous', actions: anonymousActions });
  assert.ok(projected.response.resources.user.actions.current);
  assert.ok(projected.response.resources.language.actions.show);
  assert.ok(projected.response.resources.language.actions.index);
  assert.equal(projected.response.resources.user.actions.update, undefined);
  assert.equal(projected.response.resources.user.actions.delete, undefined);
});

test('journey owns its request context and resets failed verification before disposal', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { mockJourney } = require('./mock-journey.cjs');
  const { readFixtures } = require('./fixtures.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-journey-'));
  const prior = { mock: process.env.VPSADMIN_WEBUI_MOCK, token: process.env.VPSADMIN_FIXTURE_TOKEN_FILE };
  process.env.VPSADMIN_WEBUI_MOCK = '1';
  process.env.VPSADMIN_FIXTURE_TOKEN_FILE = path.join(directory, 'token');
  fs.writeFileSync(process.env.VPSADMIN_FIXTURE_TOKEN_FILE, 'private-journey-control-token');
  try {
    for (const disposeFails of [false, true]) {
      const hooks = {};
      const calls = [];
      let disposed = false;
      const request = {
        post: async (url) => {
          assert.equal(disposed, false, 'Controller used a disposed context');
          const operation = new URL(url).pathname.split('/').pop();
          calls.push(operation);
          return { ok: () => operation !== 'verify' && !(disposeFails && operation === 'reset'), status: () => 409, json: async () => operation === 'begin' ? { fixtures: { journey: 'owned' } } : {
            missing: [{ id: 'required.read', min: 2, max: 3, count: 1 }], rejected: 1,
            failures: ['private-raw-secret-sentinel'], state: { token: 'private-raw-secret-sentinel' },
          } };
        },
        dispose: async () => { calls.push('dispose'); disposed = true; if (disposeFails) throw new Error('dispose failure'); },
      };
      mockJourney({ beforeAll: (hook) => { hooks.before = hook; }, afterAll: (hook) => { hooks.after = hook; } }, 'sample');
      await hooks.before({ playwright: { request: { newContext: async () => request } } });
      assert.equal(disposed, false);
      assert.equal(readFixtures().journey, 'owned');
      await assert.rejects(hooks.after, (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors[0].errors[0].status, 409);
        if (disposeFails) assert.equal(error.errors[0].errors[1].status, 409);
        assert.deepEqual(error.diagnostic.failures[0], {
          phase: 'verify', errorClass: 'Error', missing: [{ id: 'required.read', min: 2, max: 3, count: 1 }], omittedMissing: 0, rejected: 1,
        });
        assert.match(error.message, /required.read/);
        assert.deepEqual(error.diagnostic.failures.map((failure) => failure.phase), disposeFails ? ['verify', 'reset', 'dispose'] : ['verify']);
        assert.equal(JSON.stringify(error).includes('private-raw-secret-sentinel'), false);
        assert.equal(error.message.includes('private-raw-secret-sentinel'), false);
        assert.equal(error.errors.length, disposeFails ? 2 : 1);
        return true;
      });
      assert.deepEqual(calls, ['begin', 'verify', 'reset', 'dispose']);
      assert.deepEqual(readFixtures(), {});
    }
  } finally {
    if (prior.mock === undefined) delete process.env.VPSADMIN_WEBUI_MOCK; else process.env.VPSADMIN_WEBUI_MOCK = prior.mock;
    if (prior.token === undefined) delete process.env.VPSADMIN_FIXTURE_TOKEN_FILE; else process.env.VPSADMIN_FIXTURE_TOKEN_FILE = prior.token;
    fs.rmSync(directory, { recursive: true });
  }
});

test('journey reports failed cleanup phases while preserving original errors and continuing cleanup', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { mockJourney } = require('./mock-journey.cjs');
  const { readFixtures } = require('./fixtures.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-journey-phases-'));
  const prior = { mock: process.env.VPSADMIN_WEBUI_MOCK, token: process.env.VPSADMIN_FIXTURE_TOKEN_FILE };
  process.env.VPSADMIN_WEBUI_MOCK = '1';
  process.env.VPSADMIN_FIXTURE_TOKEN_FILE = path.join(directory, 'token');
  fs.writeFileSync(process.env.VPSADMIN_FIXTURE_TOKEN_FILE, 'private-journey-control-token');
  try {
    for (const phases of [['verify'], ['reset'], ['dispose'], ['verify', 'reset', 'dispose']]) {
      const hooks = {};
      const calls = [];
      const original = Object.fromEntries(phases.map((phase) => {
        const error = new TypeError('private-raw-secret-sentinel');
        error.status = 503;
        error.name = 'private-raw-secret-sentinel';
        return [phase, error];
      }));
      const request = {
        post: async (url) => {
          const phase = new URL(url).pathname.split('/').pop();
          calls.push(phase);
          if (original[phase]) throw original[phase];
          return { ok: () => true, json: async () => ({ fixtures: { journey: 'owned' } }) };
        },
        dispose: async () => { calls.push('dispose'); if (original.dispose) throw original.dispose; },
      };
      mockJourney({ beforeAll: (hook) => { hooks.before = hook; }, afterAll: (hook) => { hooks.after = hook; } }, 'sample');
      await hooks.before({ playwright: { request: { newContext: async () => request } } });
      await assert.rejects(hooks.after, (error) => {
        assert.ok(error instanceof AggregateError);
        const retained = error.errors.flatMap((failure) => failure instanceof AggregateError ? failure.errors : [failure]);
        assert.equal(retained.length, phases.length);
        for (const [index, phase] of phases.entries()) {
          assert.equal(retained[index], original[phase]);
          assert.equal(retained[index].status, 503);
        }
        assert.deepEqual(error.diagnostic.failures, phases.map((phase) => ({ phase, errorClass: 'Error' })));
        assert.equal(error.diagnostic.omittedFailures, 0);
        assert.equal(error.message.includes('private-raw-secret-sentinel'), false);
        assert.equal(JSON.stringify(error).includes('private-raw-secret-sentinel'), false);
        return true;
      });
      assert.deepEqual(calls, ['begin', 'verify', 'reset', 'dispose']);
      assert.deepEqual(readFixtures(), {});
    }
  } finally {
    if (prior.mock === undefined) delete process.env.VPSADMIN_WEBUI_MOCK; else process.env.VPSADMIN_WEBUI_MOCK = prior.mock;
    if (prior.token === undefined) delete process.env.VPSADMIN_FIXTURE_TOKEN_FILE; else process.env.VPSADMIN_FIXTURE_TOKEN_FILE = prior.token;
    fs.rmSync(directory, { recursive: true });
  }
});

test('a refused journey begin never verifies or resets another active scenario', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { mockJourney } = require('./mock-journey.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-journey-refused-'));
  const prior = { mock: process.env.VPSADMIN_WEBUI_MOCK, token: process.env.VPSADMIN_FIXTURE_TOKEN_FILE };
  process.env.VPSADMIN_WEBUI_MOCK = '1';
  process.env.VPSADMIN_FIXTURE_TOKEN_FILE = path.join(directory, 'token');
  fs.writeFileSync(process.env.VPSADMIN_FIXTURE_TOKEN_FILE, 'private-journey-control-token');
  try {
    const hooks = {};
    const calls = [];
    const request = {
      post: async (url) => { calls.push(new URL(url).pathname.split('/').pop()); return { ok: () => false, json: async () => ({ error: 'previous scenario active' }) }; },
      dispose: async () => { calls.push('dispose'); },
    };
    mockJourney({ beforeAll: (hook) => { hooks.before = hook; }, afterAll: (hook) => { hooks.after = hook; } }, 'sample');
    await assert.rejects(() => hooks.before({ playwright: { request: { newContext: async () => request } } }), /previous scenario active/);
    await hooks.after();
    assert.deepEqual(calls, ['begin', 'dispose']);
  } finally {
    if (prior.mock === undefined) delete process.env.VPSADMIN_WEBUI_MOCK; else process.env.VPSADMIN_WEBUI_MOCK = prior.mock;
    if (prior.token === undefined) delete process.env.VPSADMIN_FIXTURE_TOKEN_FILE; else process.env.VPSADMIN_FIXTURE_TOKEN_FILE = prior.token;
    fs.rmSync(directory, { recursive: true });
  }
});


test('shared bootstrap language list stays finite and preserves authored domain routes', async () => {
  const identity = accounts().user;
  const definition = { fixtures: {}, routes: [], session: { identities: [identity], actionsByRole: { user: {} } } };
  const shared = withSession(definition);
  const route = shared.routes.find((row) => row.id === 'session.languages');
  assert.equal(route.min, 0);
  assert.equal(route.max, 100);
  assert.deepEqual(route.response.json.response.languages.map((row) => [row.id, row.code]), [[1, 'en'], [2, 'cs']]);
  const scenario = new Scenario('bootstrap-language', shared);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/languages'))).status, 200);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/languages?unknown=1'))).status, 599);
  assert.equal((await scenario.dispatch(request('POST', '/v7.0/languages', {}))).status, 599);
  const authored = { id: 'domain.languages', method: 'GET', path: '/v7.0/languages', min: 1, max: 2, response: { json: ok({ languages: [] }) } };
  const domain = withSession({ ...definition, routes: [authored] });
  assert.equal(domain.routes.find((row) => row.id === 'session.languages'), undefined);
  assert.equal(domain.routes[0], authored);
});


test('support favicon is optional, absent and limited to eight requests without domain effects', async () => {
  const { supportPages } = require('./mock/scenarios/support-pages.cjs');
  const scenario = new Scenario('support-favicon', withSession(supportPages()));
  const before = scenario.result();
  const state = structuredClone(scenario.state);
  assert.equal(before.counts['session.favicon'], 0);
  assert.equal(before.missing.some((row) => row.id === 'session.favicon'), false);
  for (let count = 1; count <= 8; count += 1) {
    assert.deepEqual(await scenario.dispatch(request('GET', '/favicon.ico')), {
      status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: '',
    });
    assert.equal(scenario.result().counts['session.favicon'], count);
    assert.equal(scenario.result().rejected, 0);
  }
  assert.deepEqual(scenario.result().missing, before.missing);
  assert.deepEqual(scenario.state, state);
  assert.deepEqual({ ...scenario.result().counts, 'session.favicon': 0 }, before.counts);
  assert.equal((await scenario.dispatch(request('GET', '/favicon.ico'))).status, 599);
  assert.equal(scenario.result().counts['session.favicon'], 8);
  assert.deepEqual(scenario.result().rejectionDetails[0].candidates, [
    { id: 'session.favicon', category: 'maximum', min: 0, max: 8, count: 8 },
  ]);
  assert.deepEqual(scenario.state, state);
  assert.deepEqual({ ...scenario.result().counts, 'session.favicon': 0 }, before.counts);
});

test('support favicon rejects other methods, paths, query and bodies without consuming its allowance', async () => {
  const { supportPages } = require('./mock/scenarios/support-pages.cjs');
  for (const incoming of [
    request('HEAD', '/favicon.ico'), request('POST', '/favicon.ico'),
    request('GET', '/favicon.png'), request('GET', '/favicon.ico/'),
    request('GET', '/favicon.ico?unknown=1'), request('GET', '/favicon.ico?unknown='),
    request('GET', '/favicon.ico', {}), request('GET', '/favicon.ico', null),
    { method: 'GET', url: '/favicon.ico', rawBody: 'x', headers: { 'content-type': 'text/plain' } },
    request('GET', '/v7.0/unknown'),
  ]) {
    const scenario = new Scenario('support-favicon-negative', withSession(supportPages()));
    const before = scenario.result().counts;
    const state = structuredClone(scenario.state);
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    assert.deepEqual(scenario.result().counts, before);
    assert.equal(scenario.result().rejected, 1);
    assert.deepEqual(scenario.state, state);
  }
});

test('shared favicon needs an explicit scenario opt-in and keeps the configured maximum', async () => {
  const definition = { fixtures: {}, routes: [], session: {} };
  const absent = new Scenario('favicon-absent', withSession(definition));
  assert.equal(Object.hasOwn(absent.result().counts, 'session.favicon'), false);
  assert.equal((await absent.dispatch(request('GET', '/favicon.ico'))).status, 599);
  for (const faviconMax of [1, Number.MAX_SAFE_INTEGER]) {
    const configured = withSession({ ...definition, session: { faviconMax } });
    const route = configured.routes.find((row) => row.id === 'session.favicon');
    assert.equal(route.min, 0);
    assert.equal(route.max, faviconMax);
  }
});

test('shared favicon configuration rejects every nonpositive or unsafe integer', () => {
  for (const faviconMax of [undefined, null, false, 0, -1, 1.5, '8', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => withSession({ routes: [], session: { faviconMax } }), /faviconMax must be a positive safe integer/);
  }
});

test('declared favicon allowances stay finite across all real scenario factories', async () => {
  const factories = require('./mock/scenarios/index.cjs');
  const allowances = {
    'admin-cluster': 13, auth: 31, 'incident-escalation': 2, jumpto: 4, 'misc-pages': 5,
    'navigation-readonly': 6, 'networking-dns-networking': 11, 'networking-dns-dns': 4,
    'security-advisories': 18, storage: 4, 'support-pages': 8, theme: 21, transactions: 5, userns: 3,
    'users-admin': 6, 'users-self-service': 13, 'vps-admin-core': 4, 'vps-admin-ops': 6,
    'vps-lifecycle': 3, 'vps-user-core': 4, 'vps-user-ops': 2,
  };
  assert.deepEqual(Object.keys(factories).sort(), Object.keys(allowances).sort());
  const { vpsFrame } = require('./mock/scenarios/vps-lifecycle.cjs');
  assert.equal(Object.hasOwn(vpsFrame([]).definition().session, 'faviconMax'), false);
  for (const [name, maximum] of Object.entries(allowances)) {
    const scenario = new Scenario(name, await factories[name]());
    const before = scenario.result();
    const state = structuredClone(scenario.state);
    assert.equal(before.counts['session.favicon'], 0, name);
    assert.equal(before.missing.some((row) => row.id === 'session.favicon'), false, name);
    for (let count = 1; count <= maximum; count += 1) {
      assert.equal((await scenario.dispatch(request('GET', '/favicon.ico'))).status, 404, name);
      assert.equal(scenario.result().counts['session.favicon'], count, name);
    }
    assert.equal(scenario.result().rejected, 0, name);
    assert.deepEqual(scenario.result().missing, before.missing, name);
    assert.deepEqual(scenario.state, state, name);
    assert.deepEqual({ ...scenario.result().counts, 'session.favicon': 0 }, before.counts, name);
    assert.equal((await scenario.dispatch(request('GET', '/favicon.ico'))).status, 599, name);
    assert.deepEqual(scenario.result().rejectionDetails[0].candidates, [
      { id: 'session.favicon', category: 'maximum', min: 0, max: maximum, count: maximum },
    ], name);
    assert.deepEqual(scenario.state, state, name);
    assert.deepEqual({ ...scenario.result().counts, 'session.favicon': 0 }, before.counts, name);
  }
});

test('networking and DNS favicon allowances are eleven and four with independent counts', async () => {
  const factories = require('./mock/scenarios/index.cjs');
  const networking = new Scenario('networking', await factories['networking-dns-networking']());
  const dns = new Scenario('dns', await factories['networking-dns-dns']());
  assert.equal(networking.routes.find((row) => row.id === 'session.favicon').max, 11);
  assert.equal(dns.routes.find((row) => row.id === 'session.favicon').max, 4);
  assert.notEqual(networking.state, dns.state);
  assert.equal((await networking.dispatch(request('GET', '/favicon.ico'))).status, 404);
  assert.equal(dns.result().counts['session.favicon'], 0);
  assert.equal((await dns.dispatch(request('GET', '/favicon.ico'))).status, 404);
  assert.equal(networking.result().counts['session.favicon'], 1);
  assert.equal(dns.result().counts['session.favicon'], 1);
});

test('auth language reads allow the fifteen authored consumers with strict boundaries', async () => {
  const factories = require('./mock/scenarios/index.cjs');
  const scenario = new Scenario('auth', await factories.auth());
  const before = scenario.result();
  const state = structuredClone(scenario.state);
  assert.equal(scenario.routes.find((route) => route.id === 'auth.languages').min, 1);
  assert.ok(before.missing.some((route) => route.id === 'auth.languages'));
  for (const invalid of [
    request('POST', '/v7.0/languages'),
    request('GET', '/v7.0/languages?language[code]=en'),
    request('GET', '/v7.0/languages', {}),
  ]) {
    assert.equal((await scenario.dispatch(invalid)).status, 599);
    assert.equal(scenario.result().counts['auth.languages'], 0);
  }
  for (let count = 1; count <= 15; count += 1) {
    const reply = await scenario.dispatch(request('GET', '/v7.0/languages'));
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.json.response.languages.map(({ id, code }) => ({ id, code })), [
      { id: 1, code: 'en' }, { id: 2, code: 'cs' },
    ]);
    assert.equal(scenario.result().counts['auth.languages'], count);
  }
  assert.equal(scenario.result().missing.some((route) => route.id === 'auth.languages'), false);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/languages'))).status, 599);
  assert.deepEqual(scenario.result().rejectionDetails.at(-1).candidates, [
    { id: 'auth.languages', category: 'maximum', min: 1, max: 15, count: 15 },
  ]);
  assert.deepEqual(scenario.state, state);
  assert.deepEqual({ ...scenario.result().counts, 'auth.languages': 0 }, before.counts);
  assert.deepEqual(scenario.result().missing, before.missing.filter((route) => route.id !== 'auth.languages'));
});

test('auth language persistence keeps the two ordered numeric updates', async () => {
  const factories = require('./mock/scenarios/index.cjs');
  const scenario = new Scenario('auth', await factories.auth());
  const update = (language) => request('PUT', '/v7.0/users/2', { user: { language } });
  for (const language of [1, '2', 3]) {
    assert.equal((await scenario.dispatch(update(language))).status, 599);
    assert.equal(scenario.state.languageChanges, 0);
  }
  for (const [index, language] of [2, 1].entries()) {
    const reply = await scenario.dispatch(update(language));
    assert.equal(reply.status, 200);
    assert.equal(reply.json.response.user.language.id, language);
    assert.equal(reply.json.response.user.language.code, language === 2 ? 'cs' : 'en');
    assert.equal(scenario.state.languageChanges, index + 1);
  }
  assert.equal((await scenario.dispatch(update(2))).status, 599);
  assert.equal(scenario.result().counts['auth.language'], 2);
});

test('all five VPS factories accept only the existing resource include alternatives', async () => {
  const factories = require('./mock/scenarios/index.cjs');
  for (const name of ['vps-lifecycle', 'vps-user-core', 'vps-user-ops', 'vps-admin-core', 'vps-admin-ops']) {
    const scenario = new Scenario(name, await factories[name]());
    const before = scenario.result();
    const state = structuredClone(scenario.state);
    for (const userId of [2, 3]) {
      const path = `/v7.0/users/${userId}/cluster_resources`;
      const url = (include, environment = 11) => `${path}?${new URLSearchParams({
        'cluster_resource[environment]': String(environment), '_meta[includes]': include,
      })}`;
      const route = scenario.routes.find((row) => row.id === `resources-${userId}`);
      assert.equal(route.min, 0, name);
      assert.equal(route.max, 300, name);
      let original;
      for (const include of ['environment,cluster_resource', 'cluster_resource']) {
        const reply = await scenario.dispatch(request('GET', url(include)));
        assert.equal(reply.status, 200, name);
        const rows = reply.json.response.cluster_resources;
        assert.equal(rows.length, 7, name);
        assert.deepEqual(rows.map((row) => row._meta.path_params),
          rows.map((row) => [userId, row.id]), name);
        assert.ok(rows.every((row) => row.environment.id === 11 && row.value === 999999), name);
        if (original) assert.deepEqual(reply.json, original, name);
        original = reply.json;
      }
      for (const invalid of [
        request('GET', url('unrelated')),
        request('GET', url('cluster_resource', 12)),
        request('GET', `${url('cluster_resource')}&cluster_resource[unrelated]=1`),
        request('POST', url('cluster_resource')),
        request('GET', url('cluster_resource'), {}),
      ]) assert.equal((await scenario.dispatch(invalid)).status, 599, name);
      assert.equal(scenario.result().counts[`resources-${userId}`], 2, name);
    }
    assert.deepEqual(scenario.state, state, name);
    assert.deepEqual(scenario.result().missing, before.missing, name);
    assert.deepEqual({ ...scenario.result().counts, 'resources-2': 0, 'resources-3': 0 }, before.counts, name);
  }
});

test('support page reads declare exact nested resources and strict outage includes', async () => {
  const { supportPages } = require('./mock/scenarios/support-pages.cjs');
  const definition = supportPages();
  for (const role of ['user', 'admin']) {
    const actions = definition.session.actionsByRole[role];
    for (const name of ['oom_report.task', 'oom_report.usage', 'oom_report.stat', 'monitored_event.log']) assert.deepEqual(actions[name], ['index']);
    assert.deepEqual(actions.host_ip_address, ['index', 'show']);
    assert.ok(metadata({ role, actions }).response.resources.host_ip_address.actions.show);
  }
  assert.deepEqual(definition.session.actionsByRole.user.ip_address_assignment, ['index', 'show']);
  assert.deepEqual(definition.session.actionsByRole.anonymous['outage.handler'], ['index']);
  assert.deepEqual(definition.session.actionsByRole.anonymous.outage_update, ['index']);
  assert.equal(definition.session.actionsByRole.anonymous['oom_report.task'], undefined);
  const tasks = definition.routes.find((row) => row.id === 'support.oom.tasks');
  assert.deepEqual(tasks.response.json.response.tasks.map((row) => [row.host_pid, row.name, row._meta.path_params]), [[10, 'fixture-process', [205, 206]], [11, 'fixture-killed', [205, 207]]]);
  for (const [url, id] of [
    ['/v7.0/vps_outages?vps_outage[outage]=301&_meta[includes]=vps', 'support.affected-vps'],
    ['/v7.0/vps_outages?vps_outage[outage]=302&vps_outage[user]=2&_meta[includes]=vps,user,environment,location,node', 'support.affected-vps'],
    ['/v7.0/export_outages?export_outage[outage]=301&_meta[includes]=export', 'support.affected-exports'],
    ['/v7.0/export_outages?export_outage[outage]=302&export_outage[user]=2&_meta[includes]=export,user,environment,location,node', 'support.affected-exports'],
    ['/v7.0/users/2/cluster_resources?_meta[includes]=cluster_resource', 'vps.member-resources'],
    ['/v7.0/users/2/cluster_resources?cluster_resource[environment]=11&_meta[includes]=environment,cluster_resource', 'vps.member-resources'],
  ]) {
    const scenario = new Scenario('support-read', supportPages());
    assert.equal((await scenario.dispatch(request('GET', url))).status, 200);
    assert.equal(scenario.result().counts[id], 1);
    for (const [method, bad] of [['GET', url.replace(/includes\]=[^&]+/, 'includes]=unknown')], ['GET', `${url}&unknown=1`], ['POST', url]]) {
      const negative = new Scenario('support-read-negative', supportPages());
      assert.equal((await negative.dispatch(request(method, bad))).status, 599);
    }
  }
});

test('support homepage recent read accepts only the actual timestamp and ordering contract', async () => {
  const { supportPages } = require('./mock/scenarios/support-pages.cjs');
  const url = (since, order = 'oldest') => `/v7.0/outages?${new URLSearchParams({ 'outage[recent_since]': since, 'outage[order]': order })}`;
  for (const since of ['2026-11-28T15:00:00+00:00', '2026-11-28T16:00:00+01:00']) {
    const scenario = new Scenario('support-homepage', supportPages());
    const reply = await scenario.dispatch(request('GET', url(since)));
    assert.equal(reply.status, 200);
    assert.ok(reply.json.response.outages.some((row) => row.cs_summary === 'Veřejný výpadek pro test WebUI'));
    assert.equal(scenario.result().counts['support.recent-outages'], 1);
    assert.equal(scenario.result().counts['support.outages'], 0);
    assert.deepEqual(scenario.result().missing.find((row) => row.id === 'support.recent-outages'), { id: 'support.recent-outages', min: 2, max: 2, count: 1 });
    assert.equal((await scenario.dispatch(request('GET', url(since)))).status, 200);
    assert.equal(scenario.result().counts['support.recent-outages'], 2);
    assert.equal(scenario.result().missing.some((row) => row.id === 'support.recent-outages'), false);
    assert.equal((await scenario.dispatch(request('GET', url(since)))).status, 599);
  }
  const valid = url('2026-11-28T15:00:00+00:00');
  for (const incoming of [
    request('GET', url('not-a-date')),
    request('GET', url('2026-02-30T15:00:00+00:00')),
    request('GET', url('2026-11-28T25:00:00+00:00')),
    request('GET', url('2026-11-28T15:00:00Z')),
    request('GET', url('2026-11-28T15:00:00+00:00', 'latest')),
    request('GET', `${valid}&extra=1`),
    request('GET', '/v7.0/outages?outage[order]=oldest'),
    request('GET', `${valid}&outage[recent_since]=2026-11-28T15:00:00%2B00:00`),
    request('POST', valid, {}),
    request('GET', valid, {}),
  ]) assert.equal((await new Scenario('support-homepage-negative', supportPages()).dispatch(incoming)).status, 599);
  const ordinary = new Scenario('support-ordinary-outages', supportPages());
  assert.equal((await ordinary.dispatch(request('GET', '/v7.0/outages?outage[limit]=25&outage[state]=announced'))).status, 200);
  assert.equal(ordinary.result().counts['support.outages'], 1);
  assert.equal(ordinary.result().counts['support.recent-outages'], 0);
  assert.equal((await ordinary.dispatch(request('GET', '/v7.0/outages?outage[limit]=25&unknown=1'))).status, 599);
});

test('support OOM writes match the authored ignore-to-notify CRUD and reject unrelated mutations', async () => {
  const { supportPages } = require('./mock/scenarios/support-pages.cjs');
  for (const [role, identity, id] of [['user', 2, 211], ['admin', 1, 212]]) {
    const scenario = new Scenario('support-oom', supportPages());
    const headers = { authorization: `Bearer fixture-access-${identity}` };
    const pattern = `/webui-playwright-${role}-rule`;
    const create = { oom_report_rule: { vps: 101, action: 'ignore', cgroup_pattern: pattern } };
    const update = { oom_report_rule: { action: 'notify', cgroup_pattern: `${pattern}-edited` } };
    assert.equal((await scenario.dispatch(request('POST', '/v7.0/oom_report_rules', create, headers))).status, 200);
    assert.equal((await scenario.dispatch(request('GET', `/v7.0/oom_report_rules/${id}`, undefined, headers))).json.response.oom_report_rule.action, 'ignore');
    assert.equal((await scenario.dispatch(request('PUT', `/v7.0/oom_report_rules/${id}`, update, headers))).status, 200);
    assert.equal(scenario.state.rules.find((row) => row.id === id).action, 'notify');
    assert.equal((await scenario.dispatch(request('DELETE', `/v7.0/oom_report_rules/${id}`, {}, headers))).status, 200);
    assert.equal(scenario.state.rules.some((row) => row.id === id), false);
    for (const incoming of [
      request('POST', '/v7.0/oom_report_rules', { oom_report_rule: { ...create.oom_report_rule, action: 'notify' } }, headers),
      request('POST', '/v7.0/oom_report_rules', { oom_report_rule: { ...create.oom_report_rule, unexpected: 1 } }, headers),
      request('POST', '/v7.0/oom_report_rules?unexpected=1', create, headers),
      request('PATCH', '/v7.0/oom_report_rules', create, headers),
      request('POST', '/v7.0/oom_report_rules', create, { authorization: `Bearer fixture-access-${3 - identity}` }),
      request('DELETE', `/v7.0/oom_report_rules/${id}`, {}, headers),
    ]) {
      const negative = new Scenario('support-oom-negative', supportPages());
      assert.equal((await negative.dispatch(incoming)).status, 599);
      assert.equal(negative.state.rules.length, 1);
    }
  }
});

test('support language persistence stays own-user, typed and finite across both authored cycles', async () => {
  const { supportPages } = require('./mock/scenarios/support-pages.cjs');
  const definition = supportPages();
  assert.deepEqual(definition.session.actionsByRole.user.user, ['show', 'update']);
  assert.deepEqual(definition.session.actionsByRole.user.component, ['index']);
  assert.deepEqual(definition.session.actionsByRole.admin.user, ['index', 'show']);
  assert.equal(definition.session.actionsByRole.anonymous.user, undefined);
  // Projection uses actual captured role declarations and fails if unavailable.
  const description = metadata({ role: 'user', actions: definition.session.actionsByRole.user });
  assert.ok(description.response.resources.user.actions.update);
  assert.ok(description.response.resources.component.actions.index);
  const scenario = new Scenario('support-language', withSession(definition));
  const headers = { authorization: 'Bearer fixture-access-2' };
  for (const language of [2, 1, 2, 1]) {
    const before = await scenario.dispatch(request('GET', '/v7.0/users/2', undefined, headers));
    assert.equal(before.status, 200);
    assert.equal(before.json.response.user.language.id, language === 2 ? 1 : 2);
    const changed = await scenario.dispatch(request('PUT', '/v7.0/users/2', { user: { language } }, headers));
    assert.equal(changed.status, 200);
    assert.deepEqual(changed.json.response.user.language._meta.path_params, [language]);
    const current = await scenario.dispatch(request('GET', '/v7.0/users/current', undefined, headers));
    assert.equal(current.json.response.user.language.code, language === 2 ? 'cs' : 'en');
  }
  assert.equal(scenario.state.languageChanges, 4);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/users/2', undefined, headers))).status, 599);
  for (const incoming of [
    request('PUT', '/v7.0/users/2', { user: { language: 2, full_name: 'unrelated' } }, headers),
    request('PUT', '/v7.0/users/2', { user: { language: 1 } }, headers),
    request('PUT', '/v7.0/users/2?unexpected=1', { user: { language: 2 } }, headers),
    request('POST', '/v7.0/users/2', { user: { language: 2 } }, headers),
    request('PUT', '/v7.0/users/1', { user: { language: 2 } }, headers),
    request('PUT', '/v7.0/users/2', { user: { language: 2 } }, { authorization: 'Bearer fixture-access-1' }),
  ]) {
    const negative = new Scenario('support-language-negative', supportPages());
    assert.equal((await negative.dispatch(request('GET', '/v7.0/users/2', undefined, headers))).status, 200);
    assert.equal((await negative.dispatch(incoming)).status, 599);
    assert.equal(negative.state.languageChanges, 0);
  }
  const outOfOrder = new Scenario('support-language-order', supportPages());
  assert.equal((await outOfOrder.dispatch(request('PUT', '/v7.0/users/2', { user: { language: 2 } }, headers))).status, 599);
});

test('incident language persistence uses numeric own-user writes once in CS then EN order', async () => {
  const { incidentEscalation } = require('./mock/scenarios/incident-escalation.cjs');
  const definition = incidentEscalation();
  const headers = { authorization: 'Bearer fixture-access-2' };
  assert.deepEqual(definition.session.actionsByRole.user.language, ['index', 'show']);
  assert.deepEqual(definition.session.actionsByRole.user.user, ['show', 'available_ips', 'update']);
  assert.equal(definition.session.actionsByRole.admin.user.includes('update'), false);
  assert.equal(definition.session.actionsByRole.admin.language, undefined);
  const description = metadata({ role: 'user', actions: definition.session.actionsByRole.user });
  assert.ok(description.response.resources.language.actions.index);
  assert.ok(description.response.resources.user.actions.update);
  for (const route of definition.routes.filter((row) => row.method !== 'GET')) {
    assert.deepEqual(route.headers, { authorization: `Bearer fixture-access-${route.id.startsWith('incident.language.') ? 2 : 1}` });
  }
  const scenario = new Scenario('incident-language', withSession(definition));
  for (const [id, code] of [[2, 'cs'], [1, 'en']]) {
    const response = await scenario.dispatch(request('PUT', '/v7.0/users/2', { user: { language: id } }, headers));
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.response._meta.path_params, [2]);
    assert.deepEqual(response.json.response.user.language._meta.path_params, [id]);
    for (const path of ['/v7.0/users/2', '/v7.0/users/current']) {
      const readback = await scenario.dispatch(request('GET', path, undefined, headers));
      assert.equal(readback.status, 200);
      assert.equal(readback.json.response.user.language.id, id);
      assert.equal(readback.json.response.user.language.code, code);
    }
    assert.equal(scenario.result().counts[`incident.language.${code}`], 1);
  }
  assert.equal(scenario.result().missing.some((row) => row.id.startsWith('incident.language.')), false);
  for (const incoming of [
    request('PUT', '/v7.0/users/2', { user: { language: '2' } }, headers),
    request('PUT', '/v7.0/users/2', { user: { language: 'cs' } }, headers),
    request('PUT', '/v7.0/users/2', { user: { language: 3 } }, headers),
    request('PUT', '/v7.0/users/2', { user: { language: 2, full_name: 'unrelated' } }, headers),
    request('PUT', '/v7.0/users/1', { user: { language: 2 } }, headers),
    request('POST', '/v7.0/users/2', { user: { language: 2 } }, headers),
    request('PUT', '/v7.0/users/2?unexpected=1', { user: { language: 2 } }, headers),
    request('PUT', '/v7.0/users/2', { user: { language: 2 } }, { authorization: 'Bearer fixture-access-1' }),
    request('PUT', '/v7.0/users/2', { user: { language: 2 } }),
    request('PUT', '/v7.0/users/2', { user: { language: 1 } }, headers),
  ]) {
    const negative = new Scenario('incident-language-negative', withSession(incidentEscalation()));
    assert.equal((await negative.dispatch(incoming)).status, 599);
    const readback = await negative.dispatch(request('GET', '/v7.0/users/2', undefined, headers));
    assert.equal(readback.json.response.user.language.id, 1);
    assert.equal(negative.result().counts['incident.language.cs'], 0);
    assert.equal(negative.result().counts['incident.language.en'], 0);
  }
  for (const sequence of [[2, 2], [2, 1, 1]]) {
    const repeated = new Scenario('incident-language-repeat', withSession(incidentEscalation()));
    for (const id of sequence.slice(0, -1)) assert.equal((await repeated.dispatch(request('PUT', '/v7.0/users/2', { user: { language: id } }, headers))).status, 200);
    assert.equal((await repeated.dispatch(request('PUT', '/v7.0/users/2', { user: { language: sequence.at(-1) } }, headers))).status, 599);
    assert.equal(repeated.result().counts['incident.language.cs'], 1);
    assert.equal(repeated.result().counts['incident.language.en'], sequence.length === 3 ? 1 : 0);
  }
});

test('incident retired report requires exactly its one authored visit', async () => {
  const { incidentEscalation } = require('./mock/scenarios/incident-escalation.cjs');
  const definition = incidentEscalation();
  const retired = definition.routes.find((row) => row.id === 'incident.report.retired');
  assert.equal(retired.min, 1);
  assert.equal(retired.max, 1);
  for (const name of ['matched', 'error', 'unmatched']) {
    const route = definition.routes.find((row) => row.id === `incident.report.${name}`);
    assert.equal(route.min, 2);
    assert.equal(route.max, 12);
  }
  const scenario = new Scenario('incident-retired', definition);
  const incoming = request('GET', '/v7.0/incident_reports/205?_meta[includes]=user,vps,ip_address_assignment');
  assert.equal((await scenario.dispatch(incoming)).status, 200);
  assert.equal(scenario.result().missing.some((row) => row.id === retired.id), false);
  assert.equal((await scenario.dispatch(incoming)).status, 599);
  assert.equal(scenario.result().counts[retired.id], 1);
});

test('incident VPS info reads accept actual and prior includes while rejecting unknown contracts', async () => {
  const { incidentEscalation } = require('./mock/scenarios/incident-escalation.cjs');
  const headers = { authorization: 'Bearer fixture-access-1' };
  const includes = [
    'node__location__environment,user,os_template,user_namespace_map',
    'node__location__environment,user,os_template,pool',
    'node__location',
    'node,pool,user,os_template',
  ];
  for (const id of [101, 102]) {
    const url = (value) => `/v7.0/vpses/${id}?${new URLSearchParams({ '_meta[includes]': value })}`;
    for (const value of includes) {
      const scenario = new Scenario('incident-info', incidentEscalation());
      const response = await scenario.dispatch(request('GET', url(value), undefined, headers));
      assert.equal(response.status, 200);
      assert.equal(response.json.response.vps.id, id);
      assert.deepEqual(response.json.response._meta.path_params, [id]);
      assert.equal(scenario.result().counts[`incident.vps.${id}`], 1);
      assert.equal(scenario.result().rejected, 0);
    }
    for (const incoming of [
      request('GET', url('unknown'), undefined, headers),
      request('GET', `${url(includes[0])}&vps[unknown]=1`, undefined, headers),
      request('POST', url(includes[0]), undefined, headers),
    ]) {
      const negative = new Scenario('incident-info-negative', incidentEscalation());
      assert.equal((await negative.dispatch(incoming)).status, 599);
      assert.equal(negative.result().counts[`incident.vps.${id}`], 0);
      assert.equal(negative.result().rejected, 1);
    }
  }
});

test('incident VPS member rows omit exactly seven fields and retain live canonical effects', async () => {
  const { incidentEscalation } = require('./mock/scenarios/incident-escalation.cjs');
  const definition = incidentEscalation();
  const scenario = new Scenario('incident-vps-roles', definition);
  const excluded = ['in_rescue_mode', 'autostart_enable', 'autostart_priority', 'map_mode', 'info', 'remind_after_date', 'incident_warning'].sort();
  const user = metadata({ role: 'user', actions: { vps: ['index', 'show'] } }).response.resources.vps.actions;
  const admin = metadata({ role: 'admin', actions: { vps: ['index', 'show'] } }).response.resources.vps.actions;
  const adminHeaders = { authorization: 'Bearer fixture-access-1' };
  const create = await scenario.dispatch(request('POST', '/v7.0/vpses', { vps: {
    hostname: 'webui-incidents-live', os_template: 31, ...definition.fixtures.vps.resources, info: '', user: 2, node: 13, start: false,
  } }, adminHeaders));
  assert.equal(create.status, 200);
  const canonicalCreated = create.json.response.vps;
  const url = (id) => `/v7.0/vpses/${id}?_meta[includes]=node__location__environment,user,os_template,user_namespace_map`;
  for (const id of [101, 102]) {
    const canonical = (await scenario.dispatch(request('GET', url(id), undefined, adminHeaders))).json.response.vps;
    const before = structuredClone(canonical);
    for (const action of ['index', 'show']) {
      assert.deepEqual(Object.keys(canonical).filter((key) => key !== '_meta' && !Object.hasOwn(user[action].output.parameters, key)).sort(), excluded);
      assert.equal(Object.hasOwn(admin[action].output.parameters, 'incident_warning'), false);
      for (const field of excluded.filter((name) => name !== 'incident_warning')) assert.ok(Object.hasOwn(admin[action].output.parameters, field));
    }
    for (const header of ['authorization', 'x-haveapi-oauth2-token']) {
      const headers = { [header]: header === 'authorization' ? 'Bearer fixture-access-2' : 'fixture-access-2' };
      const response = await scenario.dispatch(request('GET', url(id), undefined, headers));
      assert.equal(response.status, 200);
      assert.notEqual(response.json.response.vps, canonical);
      assert.deepEqual(response.json.response._meta.path_params, [id]);
      assert.deepEqual(response.json.response.vps, Object.fromEntries(Object.entries(canonical).filter(([field]) => !excluded.includes(field))));
      for (const field of ['incident_warning_count', 'incident_stop_threshold_count', 'incident_enforcement_enabled']) assert.equal(response.json.response.vps[field], canonical[field]);
    }
    assert.deepEqual(canonical, before);
    const adminRead = await scenario.dispatch(request('GET', url(id), undefined, { 'x-haveapi-oauth2-token': 'fixture-access-1' }));
    assert.equal(adminRead.json.response.vps, canonical);
  }
  assert.equal((await scenario.dispatch(request('PUT', '/v7.0/vpses/102', { vps: { incident_enforcement_enabled: false } }, adminHeaders))).status, 200);
  const live = await scenario.dispatch(request('GET', url(102), undefined, { authorization: 'Bearer fixture-access-2' }));
  assert.equal(live.json.response.vps.hostname, 'webui-incidents-live');
  assert.equal(live.json.response.vps.incident_enforcement_enabled, false);
  assert.equal(canonicalCreated.incident_enforcement_enabled, false);
  assert.equal(Object.hasOwn(canonicalCreated, 'in_rescue_mode'), true);
  assert.equal(scenario.result().rejected, 0);
  for (const id of [101, 102]) for (const headers of [{}, { authorization: 'Bearer fixture-access-3' }, { 'x-haveapi-oauth2-token': 'unknown' }]) {
    const negative = new Scenario('incident-vps-unknown', incidentEscalation());
    assert.equal((await negative.dispatch(request('GET', url(id), undefined, headers))).status, 599);
    assert.equal(negative.result().rejected, 1);
  }
});

test('support VPS info reads accept actual and prior includes while rejecting unknown contracts', async () => {
  const { supportPages } = require('./mock/scenarios/support-pages.cjs');
  const headers = { authorization: 'Bearer fixture-access-2' };
  const includes = [
    'node__location__environment,user,os_template,user_namespace_map',
    'node__location__environment,user,os_template,pool',
    'node__location',
    'node,pool,user,os_template',
  ];
  const url = (value) => `/v7.0/vpses/101?${new URLSearchParams({ '_meta[includes]': value })}`;
  for (const value of includes) {
    const scenario = new Scenario('support-info', supportPages());
    const response = await scenario.dispatch(request('GET', url(value), undefined, headers));
    assert.equal(response.status, 200);
    assert.equal(response.json.response.vps.id, 101);
    assert.equal(response.json.response.vps.hostname, scenario.fixtures.support.vps.hostname);
    assert.deepEqual(response.json.response._meta.path_params, [101]);
    assert.equal(scenario.result().counts['support.vps'], 1);
    assert.equal(scenario.result().rejected, 0);
  }
  for (const incoming of [
    request('GET', url('unknown'), undefined, headers),
    request('GET', `${url(includes[0])}&vps[unknown]=1`, undefined, headers),
    request('POST', url(includes[0]), undefined, headers),
  ]) {
    const negative = new Scenario('support-info-negative', supportPages());
    assert.equal((await negative.dispatch(incoming)).status, 599);
    assert.equal(negative.result().counts['support.vps'], 0);
    assert.equal(negative.result().rejected, 1);
  }
});

test('support VPS member wire row matches captured role exclusions without changing admin or canonical data', async () => {
  const { supportPages, supportSeed } = require('./mock/scenarios/support-pages.cjs');
  const canonical = supportSeed().vps;
  const excluded = ['in_rescue_mode', 'autostart_enable', 'autostart_priority', 'map_mode', 'info', 'remind_after_date'].sort();
  const user = metadata({ role: 'user', actions: { vps: ['index', 'show'] } }).response.resources.vps.actions;
  const admin = metadata({ role: 'admin', actions: { vps: ['index', 'show'] } }).response.resources.vps.actions;
  for (const action of ['index', 'show']) {
    assert.deepEqual(Object.keys(canonical).filter((key) => Object.hasOwn(admin[action].output.parameters, key)
      && !Object.hasOwn(user[action].output.parameters, key)).sort(), excluded);
  }
  const definition = supportPages();
  const route = definition.routes.find((row) => row.id === 'support.vps');
  assert.equal(route.min, 1);
  assert.equal(route.max, 40);
  const scenario = new Scenario('support-vps-roles', definition);
  const url = '/v7.0/vpses/101?_meta[includes]=node__location__environment,user,os_template,user_namespace_map';
  for (const header of ['authorization', 'x-haveapi-oauth2-token']) {
    const headers = (id) => ({ [header]: header === 'authorization' ? `Bearer fixture-access-${id}` : `fixture-access-${id}` });
    const before = await scenario.dispatch(request('GET', url, undefined, headers(1)));
    assert.equal(before.status, 200);
    assert.deepEqual(before.json.response.vps, canonical);
    const member = await scenario.dispatch(request('GET', url, undefined, headers(2)));
    assert.equal(member.status, 200);
    assert.deepEqual(member.json.response._meta, { path_params: [101] });
    assert.deepEqual(member.json.response.vps, Object.fromEntries(Object.entries(canonical).filter(([key]) => !excluded.includes(key))));
    for (const field of excluded) assert.equal(Object.hasOwn(member.json.response.vps, field), false);
    const after = await scenario.dispatch(request('GET', url, undefined, headers(1)));
    assert.equal(after.status, 200);
    assert.deepEqual(after.json.response.vps, canonical);
  }
  assert.equal(scenario.result().counts['support.vps'], 6);
  assert.equal(scenario.result().rejected, 0);
  assert.deepEqual(supportSeed().vps, canonical);
  for (const headers of [{}, { authorization: 'Bearer fixture-access-3' }, { 'x-haveapi-oauth2-token': 'unknown' }]) {
    const negative = new Scenario('support-vps-unknown-identity', supportPages());
    assert.equal((await negative.dispatch(request('GET', url, undefined, headers))).status, 599);
    assert.equal(negative.result().rejected, 1);
  }
  for (const incoming of [
    request('GET', `${url}&unexpected=1`, undefined, { authorization: 'Bearer fixture-access-2' }),
    request('POST', url, undefined, { authorization: 'Bearer fixture-access-2' }),
    request('GET', url, { vps: { info: 'unrelated' } }, { authorization: 'Bearer fixture-access-2' }),
  ]) {
    const negative = new Scenario('support-vps-role-strictness', supportPages());
    assert.equal((await negative.dispatch(incoming)).status, 599);
    assert.equal(negative.result().counts['support.vps'], 0);
    assert.equal(negative.result().rejected, 1);
  }
});

test('VPS maintenance reads provide seven typed weekdays with parent identities and strict requests', async () => {
  const { supportPages } = require('./mock/scenarios/support-pages.cjs');
  const { incidentEscalation } = require('./mock/scenarios/incident-escalation.cjs');
  const { securityAdvisories } = require('./mock/scenarios/security-advisories.cjs');
  for (const [factory, ids] of [[supportPages, [101]], [incidentEscalation, [101, 102]], [securityAdvisories, [101]]]) {
    const definition = factory();
    for (const role of ['user', 'admin']) {
      assert.deepEqual(definition.session.actionsByRole[role]['vps.maintenance_window'], ['index']);
    }
    for (const id of ids) {
      const url = `/v7.0/vpses/${id}/maintenance_windows`;
      const routeId = `vps.${id}.maintenance`;
      const route = definition.routes.find((row) => row.id === routeId);
      assert.equal(route.method, 'GET');
      assert.equal(route.path, url);
      assert.deepEqual(route.query, {});
      assert.equal(route.min, 0);
      assert.equal(route.max, 100);
      const scenario = new Scenario('maintenance-week', definition);
      const response = await scenario.dispatch(request('GET', url));
      assert.equal(response.status, 200);
      assert.deepEqual(response.json.response._meta, { total_count: 7, path_params: [id] });
      const windows = response.json.response.maintenance_windows;
      assert.deepEqual(windows.map((row) => row.weekday), [0, 1, 2, 3, 4, 5, 6]);
      for (const row of windows) {
        assert.deepEqual(Object.keys(row).sort(), ['_meta', 'closes_at', 'is_open', 'opens_at', 'weekday']);
        assert.equal(row.is_open, true);
        assert.equal(row.opens_at, 0);
        assert.equal(row.closes_at, 1440);
        assert.deepEqual(row._meta, { resolved: true, path_params: [id, id * 10 + row.weekday + 1] });
      }
      assert.equal(scenario.result().counts[routeId], 1);
      assert.equal(scenario.result().rejected, 0);
      for (const incoming of [
        request('GET', `${url}?maintenance_window[weekday]=0`),
        request('GET', `${url}?_meta[includes]=vps`),
        request('POST', url),
        request('GET', url, { maintenance_window: { is_open: false } }),
      ]) {
        const negative = new Scenario('maintenance-week-negative', factory());
        assert.equal((await negative.dispatch(incoming)).status, 599);
        assert.equal(negative.result().counts[routeId], 0);
        assert.equal(negative.result().rejected, 1);
      }
    }
  }
});

test('incident selector reads keep user assignment and admin mailbox boundaries', async () => {
  const { incidentEscalation } = require('./mock/scenarios/incident-escalation.cjs');
  const definition = incidentEscalation();
  assert.deepEqual(definition.session.actionsByRole.user.ip_address_assignment, ['index']);
  assert.equal(definition.session.actionsByRole.user.mailbox, undefined);
  assert.deepEqual(definition.session.actionsByRole.admin.mailbox, ['index']);
  assert.equal(definition.session.actionsByRole.admin.ip_address_assignment, undefined);
  for (const [url, identity, namespace] of [['/v7.0/ip_address_assignments', 2, 'ip_address_assignments'], ['/v7.0/mailboxes', 1, 'mailboxes']]) {
    const scenario = new Scenario('selector', incidentEscalation());
    const response = await scenario.dispatch(request('GET', url, undefined, { authorization: `Bearer fixture-access-${identity}` }));
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.response[namespace], []);
    const wrongRole = new Scenario('selector-wrong-role', incidentEscalation());
    assert.equal((await wrongRole.dispatch(request('GET', url, undefined, { authorization: `Bearer fixture-access-${3 - identity}` }))).status, 599);
  }
});

test('0186 PTR includes and DNS-only seed selector preserve finite roles and rows', async () => {
  const { networkingDns } = require('./mock/scenarios/networking-dns.cjs');
  const includes = ['ip_address__network,network_interface__vps', 'ip_address__network', 'network_interface__vps,ip_address__network', 'network_interface__vps', 'ip_address__network,ip_address__network_interface__vps'];
  for (const section of ['networking', 'dns']) {
    const definition = networkingDns(section);
    const scenario = new Scenario(section, withSession(definition));
    const before = JSON.stringify(definition.state);
    for (const id of [803, 806, 807]) for (const include of includes) for (const member of [1, 2]) {
      const reply = await scenario.dispatch(request('GET', `/v7.0/host_ip_addresses/${id}?_meta[includes]=${include}`, undefined, { authorization: `Bearer fixture-access-${member}` }));
      assert.equal(reply.status, 200);
      assert.equal(reply.json.response.host_ip_address.id, id);
    }
    for (const [method, suffix, body] of [['GET', '?_meta[includes]=unknown'], ['GET', '?unknown=1'], ['POST', '', {}], ['GET', '', {}]]) {
      assert.equal((await scenario.dispatch(request(method, '/v7.0/host_ip_addresses/807' + suffix, body))).status, 599);
    }
    assert.equal(JSON.stringify(definition.state) === before, true);
    for (const role of ['user', 'admin']) {
      const projected = metadata({ role, actions: definition.session.actionsByRole[role] });
      assert.equal(Boolean(projected.response.resources.vps.actions.index), section === 'dns' && role === 'user');
    }
    if (section === 'networking') {
      assert.equal((await scenario.dispatch(request('GET', '/v7.0/vpses', undefined, { authorization: 'Bearer fixture-access-2' }))).status, 599);
      continue;
    }
    const selector = scenario.routes.find((route) => route.id === 'dns-seed-vps');
    assert.deepEqual([selector.min, selector.max], [1, 1]);
    for (const incoming of [
      request('GET', '/v7.0/vpses', undefined, { authorization: 'Bearer fixture-access-1' }),
      request('GET', '/v7.0/vpses?unknown=1', undefined, { authorization: 'Bearer fixture-access-2' }),
      request('POST', '/v7.0/vpses', {}, { authorization: 'Bearer fixture-access-2' }),
      request('GET', '/v7.0/vpses', {}, { authorization: 'Bearer fixture-access-2' }),
    ]) assert.equal((await scenario.dispatch(incoming)).status, 599);
    const reply = await scenario.dispatch(request('GET', '/v7.0/vpses', undefined, { authorization: 'Bearer fixture-access-2' }));
    assert.equal(reply.status, 200);
    assert.equal(reply.json.response._meta.total_count, 8);
    assert.deepEqual(reply.json.response.vpses.map((row) => row.id), [601, 602, 603, 604, 605, 606, 607, 608]);
    for (const row of reply.json.response.vpses) assert.deepEqual(Object.keys(row).sort(), ['_meta', 'hostname', 'id']);
    assert.equal((await scenario.dispatch(request('GET', '/v7.0/vpses', undefined, { authorization: 'Bearer fixture-access-2' }))).status, 599);
    assert.equal(scenario.result().counts['dns-seed-vps'], 1);
    assert.equal(JSON.stringify(definition.state) === before, true);
  }
});

test('0186 MFA lists and filtered count responses follow authored device transitions', async () => {
  const { usersSelfService } = require('./mock/scenarios/users-self-service.cjs');
  const definition = usersSelfService();
  const scenario = new Scenario('mfa-counts', withSession(definition));
  const headers = { authorization: 'Bearer fixture-access-2' };
  const send = async (method, path, body) => {
    const reply = await scenario.dispatch(request(method, path, body, headers));
    assert.equal(reply.status, 200);
    return reply.json.response;
  };
  const query = (namespace) => `${namespace}[enabled]=true&${namespace}[limit]=0&_meta[count]=true`;
  const check = async (totp, passkey) => {
    for (const [namespace, collection, expected] of [['totp_device', 'totp_devices', totp], ['webauthn_credential', 'webauthn_credentials', passkey]]) {
      const response = await send('GET', `/v7.0/users/2/${collection}?${query(namespace)}`);
      assert.deepEqual(response[collection], []);
      assert.equal(response._meta.total_count, expected);
      const ordinary = await send('GET', `/v7.0/users/2/${collection}`);
      const value = collection === 'totp_devices' ? definition.state.totp : definition.state.credential;
      assert.equal(ordinary[collection].length, value ? 1 : 0);
      if (value) assert.deepEqual(ordinary[collection][0]._meta.path_params, [2, value.id]);
    }
  };
  for (const id of ['totp-list', 'passkeys']) assert.deepEqual(scenario.routes.filter((route) => route.id === id).map((route) => [route.min, route.max]), [[1, 120]]);
  await check(0, 1);
  await send('POST', '/v7.0/users/2/totp_devices', { totp_device: { label: 'Webui Self-Service TOTP' } });
  await check(0, 1);
  await send('POST', '/v7.0/users/2/totp_devices/304/confirm', { totp_device: { code: '123456' } });
  await check(1, 1);
  await send('PUT', '/v7.0/users/2/totp_devices/304', { totp_device: { label: 'Webui Self-Service TOTP Edited' } });
  await send('PUT', '/v7.0/users/2/totp_devices/304', { totp_device: { enabled: false } });
  await check(0, 1);
  await send('PUT', '/v7.0/users/2/totp_devices/304', { totp_device: { enabled: true } });
  await check(1, 1);
  await send('DELETE', '/v7.0/users/2/totp_devices/304', {});
  await check(0, 1);
  await send('PUT', '/v7.0/users/2/webauthn_credentials/303', { webauthn_credential: { label: definition.fixtures.user.selfService.webauthnCredential.editedLabel } });
  await send('PUT', '/v7.0/users/2/webauthn_credentials/303', { webauthn_credential: { enabled: false } });
  await check(0, 0);
  await send('PUT', '/v7.0/users/2/webauthn_credentials/303', { webauthn_credential: { enabled: true } });
  await check(0, 1);
  await send('DELETE', '/v7.0/users/2/webauthn_credentials/303', {});
  await check(0, 0);
  const snapshot = JSON.stringify(definition.state);
  for (const [namespace, collection] of [['totp_device', 'totp_devices'], ['webauthn_credential', 'webauthn_credentials']]) {
    const good = query(namespace);
    for (const bad of [good.replace('&_meta[count]=true', ''), good + '&extra=1', good.replace('[enabled]=true', '[enabled]=false'), good.replace('[enabled]=true', '[enabled]=1'), good.replace('[limit]=0', '[limit]=1'), good.replace('[count]=true', '[count]=false')]) {
      assert.equal((await scenario.dispatch(request('GET', `/v7.0/users/2/${collection}?${bad}`, undefined, headers))).status, 599);
    }
    for (const incoming of [request('POST', `/v7.0/users/2/${collection}`, {}, headers), request('GET', `/v7.0/users/2/${collection}`, {}, headers), request('GET', `/v7.0/users/2/${collection}`, undefined, { authorization: 'Bearer fixture-access-1' })]) assert.equal((await scenario.dispatch(incoming)).status, 599);
  }
  assert.equal(JSON.stringify(definition.state) === snapshot, true);
});

test('0186 tip profiles have bounded exact own-identity no-device status reads', async () => {
  const { usersSelfService } = require('./mock/scenarios/users-self-service.cjs');
  const definition = usersSelfService();
  const scenario = new Scenario('tip-counts', withSession(definition));
  for (const id of [21, 22, 23]) for (const [namespace, collection] of [['totp_device', 'totp_devices'], ['webauthn_credential', 'webauthn_credentials']]) {
    const url = `/v7.0/users/${id}/${collection}?${namespace}[enabled]=true&${namespace}[limit]=0&_meta[count]=true`;
    const headers = { authorization: `Bearer fixture-access-${id}` };
    const route = scenario.routes.find((row) => row.id === `profile-${id}-${collection}`);
    const maximum = id === 23 ? 2 : 1;
    assert.deepEqual([route.min, route.max], [1, maximum]);
    for (const incoming of [request('GET', url, undefined, { authorization: 'Bearer fixture-access-2' }), request('GET', url.replace('=true', '=1'), undefined, headers), request('GET', url.split('?')[0], undefined, headers), request('GET', url, {}, headers), request('POST', url, {}, headers)]) assert.equal((await scenario.dispatch(incoming)).status, 599);
    for (let call = 0; call < maximum; call++) {
      const reply = await scenario.dispatch(request('GET', url, undefined, headers));
      assert.equal(reply.status, 200);
      assert.deepEqual(reply.json.response[collection], []);
      assert.equal(reply.json.response._meta.total_count, 0);
    }
    assert.equal((await scenario.dispatch(request('GET', url, undefined, headers))).status, 599);
  }
  for (const collection of ['totp_devices', 'webauthn_credentials']) assert.equal((await scenario.dispatch(request('GET', `/v7.0/users/23/${collection}`, undefined, { authorization: 'Bearer fixture-access-23' }))).status, 599);
  assert.equal(definition.state.credential.enabled, true);
  assert.equal(definition.state.totp, null);
});

test('0186 transaction language writes retain numeric order, own identity and readback', async () => {
  const { transactions } = require('./mock/scenarios/transactions.cjs');
  const definition = transactions();
  const scenario = new Scenario('transaction-locale', withSession(definition));
  const headers = { authorization: 'Bearer fixture-access-2' };
  assert.ok(definition.session.actionsByRole.user.language.includes('index'));
  assert.ok(definition.session.actionsByRole.user.user.includes('update'));
  assert.equal(definition.session.actionsByRole.admin.language, undefined);
  assert.deepEqual(definition.session.actionsByRole.admin.user, ['show']);
  const write = (value, extra = {}) => request('PUT', '/v7.0/users/2', { user: { language: value, ...extra } }, headers);
  for (const incoming of [write(1), write('2'), write(2, { time_zone: 'UTC' }), request('PUT', '/v7.0/users/3', { user: { language: 2 } }, headers), request('PUT', '/v7.0/users/2', { user: { language: 2 } }, { authorization: 'Bearer fixture-access-1' }), request('PUT', '/v7.0/users/2?unknown=1', { user: { language: 2 } }, headers)]) assert.equal((await scenario.dispatch(incoming)).status, 599);
  for (const [index, id] of [2, 1, 2, 1].entries()) {
    const show = await scenario.dispatch(request('GET', '/v7.0/users/2', undefined, headers));
    assert.equal(show.status, 200);
    assert.equal(show.json.response.user.language.id, index === 0 ? 1 : [2, 1, 2, 1][index - 1]);
    assert.equal((await scenario.dispatch(write(id))).status, 200);
    for (const url of ['/v7.0/users/current']) {
      const response = await scenario.dispatch(request('GET', url, undefined, headers));
      assert.equal(response.json.response.user.language.id, id);
      assert.equal(response.json.response.user.language.code, id === 2 ? 'cs' : 'en');
    }
    assert.equal(definition.session.userRows[2].language.id, id);
    assert.equal(scenario.result().counts[`transaction.language-${index}`], 1);
  }
  assert.equal((await scenario.dispatch(write(1))).status, 599);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/users/2', undefined, headers))).status, 599);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/users/2?unknown=1', undefined, headers))).status, 599);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/users/2', {}, headers))).status, 599);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/users/2', undefined, { authorization: 'Bearer fixture-access-1' }))).status, 599);
  assert.equal(definition.session.userRows[2].language.id, 1);
});

test('0186 transaction role wire copies and concern labels preserve canonical admin rows', async () => {
  const { transactions } = require('./mock/scenarios/transactions.cjs');
  const definition = transactions();
  const scenario = new Scenario('transaction-wire', withSession(definition));
  const read = async (url, member, language = 'en', browser = false) => {
    const headers = { 'accept-language': language, ...(browser ? { 'x-haveapi-oauth2-token': `fixture-access-${member}` } : { authorization: `Bearer fixture-access-${member}` }) };
    const response = await scenario.dispatch(request('GET', url, undefined, headers));
    assert.equal(response.status, 200);
    return response.json.response;
  };
  const chainUrl = '/v7.0/transaction_chains/811?_meta[includes]=user,user_session';
  const transactionUrl = '/v7.0/transactions/821?_meta[includes]=user,node';
  const adminChain = (await read(chainUrl, 1)).transaction_chain;
  const adminTransaction = (await read(transactionUrl, 1)).transaction;
  for (const [language, label, action] of [['en', 'User', 'New login'], ['cs', 'Uživatel', 'Nové přihlášení']]) {
    const list = (await read('/v7.0/transaction_chains?transaction_chain[name]=webui-transaction-done', 2, language)).transaction_chains;
    const show = (await read(chainUrl, 2, language)).transaction_chain;
    for (const chain of [list[0], show]) {
      assert.equal(Object.hasOwn(chain, 'user'), false);
      assert.equal(chain.id, 811);
      assert.equal(chain.label, action);
      assert.deepEqual(chain.concerns, { type: 'affect', objects: [['User', 2]], labels: { User: label } });
      assert.deepEqual(chain._meta.path_params, [811]);
    }
    for (const response of [await read(transactionUrl, 2, language), await read('/v7.0/transactions?transaction[transaction_chain]=811&transaction[type]=3', 2, language, true)]) {
      const tx = response.transaction || response.transactions[0];
      for (const field of ['user', 'type', 'urgent', 'priority', 'input', 'output']) assert.equal(Object.hasOwn(tx, field), false);
      assert.equal(Object.hasOwn(tx.transaction_chain, 'user'), false);
      assert.equal(tx.transaction_chain.id, 811);
      assert.equal(tx.id, 821);
      assert.equal(tx.done, 'done');
      assert.equal(tx.success, 1);
      assert.deepEqual(tx._meta.path_params, [821]);
    }
  }
  assert.deepEqual((await read(chainUrl, 1)).transaction_chain, adminChain);
  assert.deepEqual((await read(transactionUrl, 1)).transaction, adminTransaction);
  for (const field of ['user', 'type', 'urgent', 'priority', 'input', 'output']) assert.equal(Object.hasOwn(adminTransaction, field), true);
  assert.equal(adminTransaction.type, 3);
  assert.deepEqual(adminChain.concerns.labels, { User: 'User' });
  const userMetadata = metadata({ role: 'user', actions: definition.session.actionsByRole.user }).response.resources;
  assert.ok(userMetadata.transaction.actions.index.input.parameters.type);
  for (const action of ['index', 'show']) {
    assert.equal(userMetadata.transaction_chain.actions[action].output.parameters.user, undefined);
    for (const field of ['user', 'type', 'urgent', 'priority', 'input', 'output']) assert.equal(userMetadata.transaction.actions[action].output.parameters[field], undefined);
  }
  for (const incoming of [request('POST', '/v7.0/transaction_chains/811', {}, { authorization: 'Bearer fixture-access-2' }), request('GET', chainUrl + '&unknown=1', undefined, { authorization: 'Bearer fixture-access-2' }), request('GET', transactionUrl + '&unknown=1', undefined, { authorization: 'Bearer fixture-access-2' }), request('GET', transactionUrl, {}, { authorization: 'Bearer fixture-access-2' })]) assert.equal((await scenario.dispatch(incoming)).status, 599);
});

test('all five VPS frames retain namespaced available-IP counts and exact invalid-location reads', async () => {
  const factories = require('./mock/scenarios/index.cjs');
  for (const name of ['vps-lifecycle', 'vps-user-core', 'vps-user-ops', 'vps-admin-core', 'vps-admin-ops']) {
    const scenario = new Scenario(name, await factories[name]());
    const state = structuredClone(scenario.state);
    const before = scenario.result();
    for (const userId of [2, 3]) {
      const path = `/v7.0/users/${userId}/available_ips`;
      const route = scenario.routes.find((row) => row.id === `available-${userId}`);
      assert.equal(route.min, 0, name);
      assert.equal(route.max, 300, name);
      for (const location of [12, 22]) {
        const reply = await scenario.dispatch(request('GET', `${path}?user[location]=${location}`));
        assert.equal(reply.status, 200, name);
        assert.deepEqual(reply.json.response.user, { ipv4: 10, ipv4_private: 10, ipv6: 10 }, name);
        assert.equal(Object.hasOwn(reply.json.response, 'ipv4'), false, name);
      }
      for (const invalid of [
        request('GET', `${path}?user[location]=999999`),
        request('GET', `${path}?user[unrelated]=12`),
        request('GET', `${path}?user[location]=12`, {}),
        request('POST', `${path}?user[location]=12`),
      ]) assert.equal((await scenario.dispatch(invalid)).status, 599, name);
      assert.equal(scenario.result().counts[`available-${userId}`], 2, name);
    }
    const route = scenario.routes.find((row) => row.id === 'invalid-location');
    assert.equal(route.min, 0, name);
    assert.equal(route.max, 300, name);
    for (const query of ['', '?_meta[includes]=environment']) {
      const reply = await scenario.dispatch(request('GET', `/v7.0/locations/999999${query}`));
      assert.equal(reply.status, 200, name);
      assert.equal(reply.json.status, false, name);
      assert.equal(reply.json.message, 'Location not found', name);
      assert.equal(reply.json.response, null, name);
    }
    for (const invalid of [
      request('GET', '/v7.0/locations/999999?_meta[includes]=environment,node'),
      request('GET', '/v7.0/locations/999999?location[unrelated]=1'),
      request('GET', '/v7.0/locations/999999?_meta[count]=true'),
      request('GET', '/v7.0/locations/999999', {}),
      request('POST', '/v7.0/locations/999999'),
    ]) assert.equal((await scenario.dispatch(invalid)).status, 599, name);
    assert.equal(scenario.result().counts['invalid-location'], 2, name);
    assert.deepEqual(scenario.state, state, name);
    assert.deepEqual(scenario.result().missing, before.missing, name);
    assert.deepEqual({ ...scenario.result().counts, 'available-2': 0, 'available-3': 0, 'invalid-location': 0 }, before.counts, name);
  }
});

test('navigation system history keeps its private cgroup enum and exact read contract', async () => {
  const { navigationReadonly, readonlyOverview } = require('./mock/scenarios/navigation-readonly.cjs');
  const definition = navigationReadonly();
  const route = definition.routes.find((row) => row.id === 'node.system-history');
  assert.equal(route.min, 1);
  assert.equal(route.max, 2);
  assert.equal(readonlyOverview().node.cgroup_version, 2);
  const scenario = new Scenario('history-enum', definition);
  const url = '/v7.0/node_system_states?node_system_state[node]=13&node_system_state[limit]=1000';
  const response = await scenario.dispatch(request('GET', url));
  assert.equal(response.status, 200);
  const row = response.json.response.node_system_states[0];
  assert.equal(row.id, 603);
  assert.equal(row.cgroup_version, 'cgroup_v2');
  assert.equal(row.node.cgroup_version, 2);
  for (const incoming of [request('GET', `${url}&extra=1`), request('POST', url), request('GET', url, {})]) {
    assert.equal((await new Scenario('history-negative', navigationReadonly()).dispatch(incoming)).status, 599);
  }
});

test('advisory VPS info retains the old include and accepts only its authored new include', async () => {
  const { securityAdvisories } = require('./mock/scenarios/security-advisories.cjs');
  const includes = ['node__location__environment,user,os_template,pool', 'node__location__environment,user,os_template,user_namespace_map'];
  const url = (include) => `/v7.0/vpses/101?${new URLSearchParams({ '_meta[includes]': include })}`;
  for (const include of includes) {
    const definition = securityAdvisories();
    const route = definition.routes.find((row) => row.id === 'advisory.vps');
    assert.equal(route.min, 1);
    assert.equal(route.max, 180);
    const response = await new Scenario('advisory-info', definition).dispatch(request('GET', url(include), undefined, { authorization: 'Bearer fixture-access-2' }));
    assert.equal(response.status, 200);
    assert.equal(response.json.response.vps.id, 101);
  }
  for (const incoming of [request('GET', url('unknown')), request('GET', `${url(includes[1])}&vps[incident_policy]=fixture_alpha`), request('POST', url(includes[1])), request('GET', url(includes[1]), {})]) {
    assert.equal((await new Scenario('advisory-info-negative', securityAdvisories()).dispatch(incoming)).status, 599);
  }
});

test('storage primary snapshot reads allow exactly three NAS renderings with unchanged strictness', async () => {
  const { storage } = require('./mock/scenarios/storage.cjs');
  const headers = { authorization: 'Bearer fixture-access-2' };
  for (let id = 101; id <= 109; id++) {
    const definition = storage();
    const route = definition.routes.find((row) => row.id === `storage.read.snapshots.${id}`);
    assert.equal(route.min, 1);
    assert.equal(route.max, 3);
    const url = `/v7.0/datasets/${id}/snapshots?_meta[includes]=mount`;
    const scenario = new Scenario('nas-budget', definition);
    for (let call = 0; call < 3; call++) assert.equal((await scenario.dispatch(request('GET', url, undefined, headers))).status, 200);
    assert.equal((await scenario.dispatch(request('GET', url, undefined, headers))).status, 599);
    assert.equal(scenario.result().counts[route.id], 3);
    for (const incoming of [request('GET', url.replace('=mount', '=unknown'), undefined, headers), request('GET', `${url}&extra=1`, undefined, headers), request('POST', url, undefined, headers), request('GET', url, {}, headers), request('GET', url, undefined, { authorization: 'Bearer fixture-access-1' })]) {
      const negative = new Scenario('nas-budget-negative', storage());
      assert.equal((await negative.dispatch(incoming)).status, 599);
      assert.equal(negative.result().counts[route.id], 0);
    }
  }
});

function adminHelpViewContexts() {
  return [
    ['about'], ['cluster'],
    ...[
      'vps', 'environments', 'locations', 'networks', 'ip_addresses', 'host_ip_addresses',
      'sysconfig', 'sysconfig_edit', 'network_enabled', 'dns', 'dns_new', 'dns_edit', 'dns_delete',
      'env_edit', 'location_new', 'location_edit', 'resource_packages', 'resource_packages_new',
      'resource_packages_edit', 'resource_packages_item_edit', 'resource_packages_item_delete',
      'resource_packages_delete', 'network_locations', 'location_networks', 'location_network_add_loctonet',
      'location_network_add_nettoloc', 'location_network_edit', 'ipaddr_add', 'templates', 'templates_edit',
      'template_register', 'newnode', 'node_edit', 'maintenance_lock', 'eventlog', 'log_edit',
      'helpboxes', 'helpboxes_edit',
    ].map((action) => ['cluster', action]),
    ...['kernel_parameters', 'sysctls', 'sysctl_history', 'kernel_history', 'software_versions', 'kernel_boot_evidence']
      .map((action) => ['node', action]),
  ];
}

function adminHelpViewUrl(page, action) {
  const query = { 'help_box[view]': 'true', 'help_box[limit]': '1000', 'help_box[page]': page };
  if (action !== undefined) query['help_box[action]'] = action;
  return `/v7.0/help_boxes?${new URLSearchParams(query)}`;
}

test('admin help footer admits only the authored finite contexts and typed empty views', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const scenario = new Scenario('admin-help-contexts', adminCluster());
  const state = structuredClone(scenario.state);
  for (const [page, action] of adminHelpViewContexts()) {
    const response = await scenario.dispatch(request('GET', adminHelpViewUrl(page, action), undefined,
      { authorization: 'Bearer fixture-access-1' }));
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.response.help_boxes, []);
    assert.equal(response.json.response._meta.total_count, 0);
    assert.deepEqual(scenario.state, state);
  }
  assert.equal(scenario.result().counts['cluster.help-view'], adminHelpViewContexts().length);
  assert.equal(scenario.result().counts['cluster.help'], 0);
  assert.equal(scenario.result().rejected, 0);
});

test('admin help footer rejects wrong method, body, identity, query keys and cross-page actions', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const good = adminHelpViewUrl('about');
  const changed = (change) => {
    const url = new URL(good, 'http://fixture.invalid');
    change(url.searchParams);
    return url.pathname + url.search;
  };
  const negatives = [
    ['POST', good], ['GET', good, {}],
    ['GET', good, undefined, {}],
    ['GET', good, undefined, { authorization: 'Bearer fixture-access-2' }],
    ['GET', good, undefined, { authorization: 'Bearer undeclared-fixture' }],
    ...['help_box[view]', 'help_box[limit]', 'help_box[page]'].map((key) => ['GET', changed((q) => q.delete(key))]),
    ['GET', changed((q) => q.set('help_box[view]', 'false'))],
    ['GET', changed((q) => q.set('help_box[limit]', '999'))],
    ['GET', changed((q) => q.set('_meta[includes]', 'language'))],
    ['GET', changed((q) => q.set('help_box[language]', '1'))],
    ['GET', changed((q) => q.set('help_box[extra]', 'unexpected'))],
    ['GET', changed((q) => q.append('help_box[page]', 'about'))],
    ['GET', adminHelpViewUrl('about', '')], ['GET', adminHelpViewUrl('about', 'vps')],
    ['GET', adminHelpViewUrl('cluster', '')], ['GET', adminHelpViewUrl('cluster', 'kernel_history')],
    ['GET', adminHelpViewUrl('cluster', 'webui_cluster_admin')], ['GET', adminHelpViewUrl('cluster', 'unlisted')],
    ['GET', adminHelpViewUrl('node')], ['GET', adminHelpViewUrl('node', 'dns')],
    ['GET', adminHelpViewUrl('unlisted')],
  ];
  for (const [method, url, body, headers = { authorization: 'Bearer fixture-access-1' }] of negatives) {
    const scenario = new Scenario('admin-help-negative', adminCluster());
    const state = structuredClone(scenario.state);
    assert.equal((await scenario.dispatch(request(method, url, body, headers))).status, 599);
    assert.equal(scenario.result().counts['cluster.help-view'], 0);
    assert.equal(scenario.result().counts['cluster.help'], 0);
    assert.deepEqual(scenario.state, state);
  }
});

test('admin help footer retains its minimum and accepts exactly 122 authored renders', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const scenario = new Scenario('admin-help-bounds', adminCluster());
  const route = scenario.routes.find((row) => row.id === 'cluster.help-view');
  assert.equal(route.min, 1);
  assert.equal(route.max, 122);
  assert.equal(route.body, null);
  assert.deepEqual(scenario.result().missing.find((row) => row.id === route.id),
    { id: route.id, min: 1, max: 122, count: 0 });
  const state = structuredClone(scenario.state);
  for (let count = 1; count <= 122; count += 1) {
    assert.equal((await scenario.dispatch(request('GET', adminHelpViewUrl('about'), undefined,
      { authorization: 'Bearer fixture-access-1' }))).status, 200);
    assert.equal(scenario.result().counts[route.id], count);
  }
  assert.equal(scenario.result().missing.some((row) => row.id === route.id), false);
  assert.equal(scenario.result().missing.some((row) => row.id === 'cluster.help'), true);
  assert.equal((await scenario.dispatch(request('GET', adminHelpViewUrl('about'), undefined,
    { authorization: 'Bearer fixture-access-1' }))).status, 599);
  assert.ok(scenario.result().rejectionDetails.at(-1).candidates.some((row) => row.id === route.id && row.category === 'maximum'));
  assert.deepEqual(scenario.state, state);
});

test('admin management help CRUD remains isolated from empty runtime views', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const definition = adminCluster();
  const scenario = new Scenario('admin-help-management', definition);
  const fixture = definition.fixtures.clusterAdmin.helpBox;
  const management = '/v7.0/help_boxes?' + new URLSearchParams({
    '_meta[includes]': 'language',
  });
  const headers = { authorization: 'Bearer fixture-access-1' };
  const route = scenario.routes.find((row) => row.id === 'cluster.help');
  assert.equal(route.min, 1);
  assert.equal(route.max, 100);
  const list = async () => {
    const response = await scenario.dispatch(request('GET', management, undefined, headers));
    assert.equal(response.status, 200);
    return response.json.response.help_boxes;
  };
  const view = async () => {
    const state = structuredClone(scenario.state);
    const response = await scenario.dispatch(request('GET', adminHelpViewUrl('cluster', 'helpboxes'), undefined, headers));
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.response.help_boxes, []);
    assert.deepEqual(scenario.state, state);
  };
  assert.deepEqual(await list(), []);
  await view();
  const fields = { page: 'cluster', action: 'webui_cluster_admin', content: fixture.content };
  const created = await scenario.dispatch(request('POST', '/v7.0/help_boxes', { help_box: fields }, headers));
  assert.equal(created.status, 200);
  assert.equal(created.json.response.help_box.language, null);
  assert.equal((await list())[0].content, fixture.content);
  assert.equal(scenario.state.help[0].language, null);
  await view();
  const edited = await scenario.dispatch(request('PUT', '/v7.0/help_boxes/95',
    { help_box: { ...fields, content: fixture.updatedContent } }, headers));
  assert.equal(edited.status, 200);
  assert.equal(edited.json.response.help_box.language, null);
  assert.equal((await list())[0].content, fixture.updatedContent);
  const shown = await scenario.dispatch(request('GET', '/v7.0/help_boxes/95', undefined, headers));
  assert.equal(shown.status, 200);
  assert.equal(shown.json.response.help_box.language, null);
  assert.equal(scenario.state.help[0].language, null);
  await view();
  assert.equal((await scenario.dispatch(request('DELETE', '/v7.0/help_boxes/95', {}, headers))).status, 200);
  assert.deepEqual(await list(), []);
  await view();
  assert.equal(scenario.result().rejected, 0);
  assert.equal(scenario.result().counts['help.create'], 1);
  assert.equal(scenario.result().counts['help.edit'], 1);
  assert.equal(scenario.result().counts['help.delete'], 1);

  const explicitLanguage = new Scenario('admin-help-explicit-language', adminCluster());
  const rejectLanguage = async (method, url, values) => {
    const state = structuredClone(explicitLanguage.state);
    const counts = { ...explicitLanguage.result().counts };
    assert.equal((await explicitLanguage.dispatch(request(method, url,
      { help_box: { ...values, language: 1 } }, headers))).status, 599);
    assert.deepEqual(explicitLanguage.state, state);
    assert.deepEqual(explicitLanguage.result().counts, counts);
  };
  await rejectLanguage('POST', '/v7.0/help_boxes', fields);
  assert.equal((await explicitLanguage.dispatch(request('POST', '/v7.0/help_boxes',
    { help_box: fields }, headers))).status, 200);
  await rejectLanguage('PUT', '/v7.0/help_boxes/95', { ...fields, content: fixture.updatedContent });
  assert.equal(explicitLanguage.result().rejected, 2);
});

test('admin cluster locale persistence is five ordered numeric own-user writes', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const definition = adminCluster();
  assert.deepEqual(definition.session.actionsByRole.admin.user, ['index', 'show', 'update']);
  assert.equal(definition.session.actionsByRole.user.user, undefined);
  const scenario = new Scenario('admin-locale', definition);
  const headers = { authorization: 'Bearer fixture-access-1' };
  const before = structuredClone(scenario.state);
  const members = structuredClone(definition.session.userRows);
  for (const [index, language] of [2, 1, 1, 2, 1].entries()) {
    const shown = await scenario.dispatch(request('GET', '/v7.0/users/1', undefined, headers));
    assert.equal(shown.status, 200);
    assert.equal(shown.json.response.user.language.id, index ? [2, 1, 1, 2][index - 1] : 1);
    assert.equal((await scenario.dispatch(request('PUT', '/v7.0/users/1', { user: { language } }, headers))).status, 200);
    assert.equal(definition.session.userRows[1].language.id, language);
    assert.equal(definition.session.userRows[1].language.code, language === 2 ? 'cs' : 'en');
    assert.equal(scenario.result().counts[`cluster.language-${index + 1}`], 1);
  }
  assert.equal(scenario.result().counts['cluster.admin-language'], 5);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/users/1', undefined, headers))).status, 599);
  assert.equal((await scenario.dispatch(request('PUT', '/v7.0/users/1', { user: { language: 2 } }, headers))).status, 599);
  assert.deepEqual(scenario.state, before);
  assert.deepEqual(definition.session.userRows, members);
});

test('admin cluster locale rejects wrong identity, body types, query, method and order', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const negatives = [
    ['PUT', '/v7.0/users/1', { user: { language: 1 } }],
    ['PUT', '/v7.0/users/1', { user: { language: '2' } }],
    ['PUT', '/v7.0/users/1', { user: { language: 2, extra: true } }],
    ['PUT', '/v7.0/users/1', { language: 2 }],
    ['PUT', '/v7.0/users/1', { user: { language: 2 } }, {}],
    ['PUT', '/v7.0/users/1', { user: { language: 2 } }, { authorization: 'Bearer fixture-access-2' }],
    ['PUT', '/v7.0/users/2', { user: { language: 2 } }],
    ['PUT', '/v7.0/users/1?user[extra]=1', { user: { language: 2 } }],
    ['POST', '/v7.0/users/1', { user: { language: 2 } }],
    ['GET', '/v7.0/users/1', {}], ['GET', '/v7.0/users/1?user[extra]=1'],
    ['GET', '/v7.0/users/1', undefined, {}],
  ];
  for (const [method, url, body, headers = { authorization: 'Bearer fixture-access-1' }] of negatives) {
    const definition = adminCluster();
    const scenario = new Scenario('admin-locale-negative', definition);
    const state = structuredClone(definition.session.userRows);
    assert.equal((await scenario.dispatch(request(method, url, body, headers))).status, 599);
    assert.deepEqual(definition.session.userRows, state);
    assert.equal(scenario.result().counts['cluster.language-1'], 0);
  }
});

test('misc profile language selector preserves both role projections and shared typed list', async () => {
  const { miscPages } = require('./mock/scenarios/misc-pages.cjs');
  const definition = miscPages();
  for (const role of ['admin', 'user']) {
    assert.deepEqual(definition.session.actionsByRole[role].language, ['index', 'show']);
    metadata({ role, actions: definition.session.actionsByRole[role] });
  }
  assert.equal(definition.session.actionsByRole.anonymous, undefined);
  const scenario = new Scenario('misc-language', withSession(definition));
  const state = structuredClone(scenario.state);
  for (const identity of [1, 2]) {
    const response = await scenario.dispatch(request('GET', '/v7.0/languages', undefined,
      { authorization: `Bearer fixture-access-${identity}` }));
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.response.languages.map((row) => [row.id, row.code]), [[1, 'en'], [2, 'cs']]);
  }
  const route = scenario.routes.find((row) => row.id === 'session.languages');
  assert.equal(route.min, 0);
  assert.equal(route.max, 100);
  assert.deepEqual(scenario.state, state);
  assert.equal(scenario.requests.some((row) => row.method !== 'GET'), false);
});

function adminMemberCreateBody() {
  return { user: { login: 'webui-admin-created-abc-123', password: 'webuiCreatedPasswordabc',
    full_name: 'Webui Admin Created User', email: 'webui-admin-created-abc-123@example.test',
    address: 'Webui Admin Created Address', level: 2, info: '', monthly_payment: 100, mailer_enabled: false } };
}

function adminMemberCountUrl(id, child, namespace) {
  return `/v7.0/users/${id}/${child}?` + new URLSearchParams({ [`${namespace}[enabled]`]: 'true',
    [`${namespace}[limit]`]: '0', '_meta[count]': 'true' });
}

test('admin member MFA counts retain typed empty values, authored bounds and lifecycle guards', async () => {
  const { usersAdmin } = require('./mock/scenarios/users-admin.cjs');
  const definition = usersAdmin();
  assert.deepEqual(definition.session.actionsByRole.admin['user.totp_device'], ['index']);
  assert.deepEqual(definition.session.actionsByRole.admin['user.webauthn_credential'], ['index']);
  assert.deepEqual(definition.session.actionsByRole.anonymous, {});
  assert.equal(definition.session.actionsByRole.user, undefined);
  metadata({ role: 'admin', actions: definition.session.actionsByRole.admin });
  const scenario = new Scenario('admin-member-counts', definition);
  const headers = { authorization: 'Bearer fixture-access-1' };
  const flags = structuredClone(definition.session.userRows[31]);
  for (const [child, namespace] of [['totp_devices', 'totp_device'], ['webauthn_credentials', 'webauthn_credential']]) {
    const id = `member-31.${namespace}-count`;
    assert.deepEqual(scenario.result().missing.find((row) => row.id === id), { id, min: 20, max: 22, count: 0 });
    for (let count = 1; count <= 22; count += 1) {
      const response = await scenario.dispatch(request('GET', adminMemberCountUrl(31, child, namespace), undefined, headers));
      assert.equal(response.status, 200);
      assert.deepEqual(response.json.response[child], []);
      assert.equal(response.json.response._meta.total_count, 0);
      assert.equal(scenario.result().missing.some((row) => row.id === id), count < 20);
    }
    assert.equal((await scenario.dispatch(request('GET', adminMemberCountUrl(31, child, namespace), undefined, headers))).status, 599);
  }
  assert.deepEqual(definition.session.userRows[31], flags);
  const created = new Scenario('admin-created-counts', usersAdmin());
  assert.equal((await created.dispatch(request('GET', adminMemberCountUrl(32, 'totp_devices', 'totp_device'), undefined, headers))).status, 599);
  assert.equal((await created.dispatch(request('POST', '/v7.0/users', adminMemberCreateBody(), headers))).status, 200);
  for (const [child, namespace] of [['totp_devices', 'totp_device'], ['webauthn_credentials', 'webauthn_credential']]) {
    for (let count = 1; count <= 3; count += 1) {
      assert.equal((await created.dispatch(request('GET', adminMemberCountUrl(32, child, namespace), undefined, headers))).status, 200);
    }
    assert.equal((await created.dispatch(request('GET', adminMemberCountUrl(32, child, namespace), undefined, headers))).status, 599);
  }
  const edit = { user: { login: 'webui-admin-created-abc-123', level: 2, info: 'Webui admin edit_member coverage',
    mailer_enabled: false, password_reset: false, lockout: false, language: 1, time_zone: 'UTC' } };
  assert.equal((await created.dispatch(request('PUT', '/v7.0/users/32', edit, headers))).status, 200);
  assert.equal((await created.dispatch(request('DELETE', '/v7.0/users/32', { user: { object_state: 'hard_delete' } }, headers))).status, 200);
  assert.equal((await created.dispatch(request('GET', adminMemberCountUrl(32, 'webauthn_credentials', 'webauthn_credential'), undefined, headers))).status, 599);
  assert.ok(created.result().rejectionDetails.at(-1).candidates.some((row) => row.category === 'state'));
});

test('admin member count-only routes reject ordinary lists, wrong IDs, identities, bodies and methods', async () => {
  const { usersAdmin } = require('./mock/scenarios/users-admin.cjs');
  for (const [child, namespace] of [['totp_devices', 'totp_device'], ['webauthn_credentials', 'webauthn_credential']]) {
    const good = adminMemberCountUrl(31, child, namespace);
    const negatives = [
      ['GET', `/v7.0/users/31/${child}`], ['GET', good.replace('true', 'false')],
      ['GET', good.replace('%5Blimit%5D=0', '%5Blimit%5D=1')],
      ['GET', good + '&extra=1'], ['GET', good, {}], ['POST', good],
      ['GET', good, undefined, {}], ['GET', good, undefined, { authorization: 'Bearer fixture-access-2' }],
      ['GET', good.replace('/31/', '/1/')], ['GET', good.replace('/31/', '/91/')],
    ];
    for (const [method, url, body, headers = { authorization: 'Bearer fixture-access-1' }] of negatives) {
      const definition = usersAdmin();
      const scenario = new Scenario('admin-count-negative', definition);
      const state = structuredClone(scenario.state);
      assert.equal((await scenario.dispatch(request(method, url, body, headers))).status, 599);
      assert.equal(scenario.result().counts[`member-31.${namespace}-count`], 0);
      assert.deepEqual(scenario.state, state);
    }
  }
});

test('advisory VPS member response omits exactly seven fields without changing canonical or admin rows', async () => {
  const { securityAdvisories } = require('./mock/scenarios/security-advisories.cjs');
  const { supportSeed } = require('./mock/scenarios/support-pages.cjs');
  const excluded = ['in_rescue_mode', 'autostart_enable', 'autostart_priority', 'map_mode', 'info', 'remind_after_date', 'incident_warning'].sort();
  const canonical = supportSeed().vps;
  const descriptor = metadata({ role: 'user', actions: { vps: ['show'] } }).response.resources.vps.actions.show.output.parameters;
  assert.deepEqual(Object.keys(canonical).filter((field) => field !== '_meta' && !Object.hasOwn(descriptor, field)).sort(), excluded);
  assert.ok(Object.hasOwn(descriptor, 'incident_enforcement_enabled'));
  const definition = securityAdvisories();
  const scenario = new Scenario('advisory-vps-role', definition);
  const before = structuredClone(scenario.state);
  const url = '/v7.0/vpses/101?_meta[includes]=node__location__environment,user,os_template,user_namespace_map';
  const admin = await scenario.dispatch(request('GET', url, undefined, { authorization: 'Bearer fixture-access-1' }));
  assert.equal(admin.status, 200);
  assert.deepEqual(admin.json.response.vps, canonical);
  for (const header of ['authorization', 'x-haveapi-oauth2-token']) {
    const headers = { [header]: header === 'authorization' ? 'Bearer fixture-access-2' : 'fixture-access-2' };
    const first = await scenario.dispatch(request('GET', url, undefined, headers));
    const second = await scenario.dispatch(request('GET', url, undefined, headers));
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.notEqual(first.json.response.vps, second.json.response.vps);
    assert.deepEqual(first.json.response.vps, Object.fromEntries(Object.entries(canonical).filter(([field]) => !excluded.includes(field))));
    assert.deepEqual(first.json.response._meta.path_params, [101]);
    assert.deepEqual(first.json.response.vps._meta.path_params, [101]);
    assert.equal(first.json.response.vps.incident_enforcement_enabled, canonical.incident_enforcement_enabled);
  }
  const after = await scenario.dispatch(request('GET', url, undefined, { 'x-haveapi-oauth2-token': 'fixture-access-1' }));
  assert.equal(after.status, 200);
  assert.equal(after.json.response.vps, admin.json.response.vps);
  assert.deepEqual(after.json.response.vps, canonical);
  assert.deepEqual(scenario.state, before);
  assert.equal(scenario.result().rejected, 0);
  const route = definition.routes.find((row) => row.id === 'advisory.vps');
  assert.equal(route.min, 1);
  assert.equal(route.max, 180);
  for (const incoming of [
    request('GET', url),
    request('GET', url, undefined, { authorization: 'Bearer fixture-access-3' }),
    request('GET', url, undefined, { 'x-haveapi-oauth2-token': 'unknown' }),
    request('GET', `${url}&vps[incident_policy]=fixture_alpha`, undefined, { authorization: 'Bearer fixture-access-2' }),
    request('GET', url.replace('user_namespace_map', 'unknown'), undefined, { authorization: 'Bearer fixture-access-2' }),
    request('POST', url, undefined, { authorization: 'Bearer fixture-access-2' }),
    request('GET', url, {}, { authorization: 'Bearer fixture-access-2' }),
  ]) {
    const negative = new Scenario('advisory-vps-role-negative', securityAdvisories());
    const unchanged = structuredClone(negative.state);
    assert.equal((await negative.dispatch(incoming)).status, 599);
    assert.deepEqual(negative.state, unchanged);
    assert.equal(negative.result().rejected, 1);
  }
});

test('admin help delete retains strict mutation ordering and the real client object namespace', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const definition = adminCluster();
  const scenario = new Scenario('admin-help-delete-envelope', definition);
  const headers = { authorization: 'Bearer fixture-access-1' };
  const fixture = definition.fixtures.clusterAdmin.helpBox;
  assert.equal((await scenario.dispatch(request('DELETE', '/v7.0/help_boxes/95', {}, headers))).status, 599);
  assert.deepEqual(scenario.state.help, []);
  const fields = { page: 'cluster', action: 'webui_cluster_admin', content: fixture.content };
  assert.equal((await scenario.dispatch(request('POST', '/v7.0/help_boxes', { help_box: fields }, headers))).status, 200);
  assert.equal((await scenario.dispatch(request('PUT', '/v7.0/help_boxes/95',
    { help_box: { ...fields, content: fixture.updatedContent } }, headers))).status, 200);
  const live = structuredClone(scenario.state.help);
  assert.equal((await scenario.dispatch(request('DELETE', '/v7.0/help_boxes/95', undefined, headers))).status, 599);
  assert.equal((await scenario.dispatch(request('DELETE', '/v7.0/help_boxes/95', { extra: true }, headers))).status, 599);
  assert.deepEqual(scenario.state.help, live);
  const response = await scenario.dispatch(request('DELETE', '/v7.0/help_boxes/95', {}, headers));
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.response, { help_box: {}, _meta: {} });
  assert.deepEqual(scenario.state.help, []);
  assert.equal(scenario.result().counts['help.delete'], 1);
  assert.equal((await scenario.dispatch(request('DELETE', '/v7.0/help_boxes/95', {}, headers))).status, 599);
  const view = await scenario.dispatch(request('GET', adminHelpViewUrl('cluster', 'helpboxes'), undefined, headers));
  assert.equal(view.status, 200);
  assert.deepEqual(view.json.response.help_boxes, []);
});

test('admin cluster network rows retain inventory and the real public access enum', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const scenario = new Scenario('admin-network-enum', adminCluster());
  const before = structuredClone(scenario.state);
  const response = await scenario.dispatch(request('GET', '/v7.0/networks', undefined,
    { authorization: 'Bearer fixture-access-1' }));
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.response.networks.map((row) => [row.id, row.role, row.enabled, row.managed,
    row.ip_version, row.prefix, row.total_count, row.assigned_count, row.owned_count, row.available_count, row.used_count]),
  [51, 52, 53].map((id) => [id, 'public_access', true, true, 4, 24, 254, 1, 1, 252, 2]));
  assert.deepEqual(scenario.state, before);
  assert.equal(scenario.result().rejected, 0);
});

test('0194 transaction reads validate declared identities before counts and follow session precedence', async () => {
  const factories = require('./mock/scenarios/index.cjs');
  const cases = [
    ['Bearer admin', { authorization: 'Bearer fixture-access-1' }, 1],
    ['Bearer member', { authorization: 'Bearer fixture-access-2' }, 2],
    ['browser admin', { 'x-haveapi-oauth2-token': 'fixture-access-1' }, 1],
    ['browser member', { 'x-haveapi-oauth2-token': 'fixture-access-2' }, 2],
    ['matching admin pair', { authorization: 'Bearer fixture-access-1', 'x-haveapi-oauth2-token': 'fixture-access-1' }, 1],
    ['matching member pair', { authorization: 'Bearer fixture-access-2', 'x-haveapi-oauth2-token': 'fixture-access-2' }, 2],
    ['admin Bearer wins conflict', { authorization: 'Bearer fixture-access-1', 'x-haveapi-oauth2-token': 'fixture-access-2' }, 1],
    ['member Bearer wins conflict', { authorization: 'Bearer fixture-access-2', 'x-haveapi-oauth2-token': 'fixture-access-1' }, 2],
    ['admin Bearer ignores unknown secondary', { authorization: 'Bearer fixture-access-1', 'x-haveapi-oauth2-token': 'unknown-secondary' }, 1],
    ['member Bearer ignores unknown secondary', { authorization: 'Bearer fixture-access-2', 'x-haveapi-oauth2-token': 'unknown-secondary' }, 2],
    ['empty Bearer falls back to admin', { authorization: 'Bearer ', 'x-haveapi-oauth2-token': 'fixture-access-1' }, 1],
    ['empty Bearer falls back to member', { authorization: 'Bearer ', 'x-haveapi-oauth2-token': 'fixture-access-2' }, 2],
    ['empty Authorization falls back to admin', { authorization: '', 'x-haveapi-oauth2-token': 'fixture-access-1' }, 1],
    ['empty Authorization falls back to member', { authorization: '', 'x-haveapi-oauth2-token': 'fixture-access-2' }, 2],
    ['missing credentials', {}, null],
    ['both credentials empty', { authorization: '', 'x-haveapi-oauth2-token': '' }, null],
    ['empty Bearer without fallback', { authorization: 'Bearer ' }, null],
    ['unknown Bearer', { authorization: 'Bearer unknown-effective' }, null],
    ['unknown browser token', { 'x-haveapi-oauth2-token': 'unknown-effective' }, null],
    ['unknown Bearer cannot fall back', { authorization: 'Bearer unknown-effective', 'x-haveapi-oauth2-token': 'fixture-access-1' }, null],
    ['non-Bearer effective token cannot fall back', { authorization: 'Basic unknown-effective', 'x-haveapi-oauth2-token': 'fixture-access-2' }, null],
  ];
  for (const [label, headers, identity] of cases) {
    const definition = await factories.transactions();
    const scenario = new Scenario('transaction-identities', definition);
    assert.equal(definition.routes.filter((route) => route.id === 'session.sidebar').length, 1);
    assert.equal(definition.routes.find((route) => route.id === 'session.sidebar').match, definition.routes.find((route) => route.id === 'transaction.chains').match);
    const userRows = JSON.stringify(definition.session.userRows);
    const state = JSON.stringify(scenario.state);
    const reads = [
      ['transaction.chains', '/v7.0/transaction_chains?transaction_chain[name]=webui-transaction-done', 'transaction_chains'],
      ['transaction.chains', '/v7.0/transaction_chains?transaction_chain[limit]=10', 'transaction_chains'],
    ];
    for (const fixture of Object.values(definition.fixtures.transactions.states)) reads.push(
      [`chain-${fixture.id}`, `/v7.0/transaction_chains/${fixture.id}?_meta[includes]=user,user_session`, 'transaction_chain'],
      [`transactions-${fixture.id}`, `/v7.0/transactions?transaction[transaction_chain]=${fixture.id}`, 'transactions'],
      [`transaction-${fixture.transactionId}`, `/v7.0/transactions/${fixture.transactionId}?_meta[includes]=user,node`, 'transaction'],
    );
    assert.equal(reads.length, 14);
    for (const [id, url, field] of reads) {
      const before = scenario.result();
      const reply = await scenario.dispatch(request('GET', url, undefined, headers));
      if (identity === null) {
        assert.equal(reply.status, 599, label);
        assert.deepEqual(reply.json, { status: false, message: 'Fixture request contract failed' });
        assert.deepEqual(scenario.result().counts, before.counts, label);
        assert.equal(scenario.result().rejected, before.rejected + 1, label);
        assert.equal(scenario.requests.at(-1).failed, true, label);
        assert.equal(scenario.failures.at(-1).includes('unknown-effective'), false);
      } else {
        assert.equal(reply.status, 200, label);
        assert.equal(scenario.requests.at(-1).id, id, label);
        const value = reply.json.response[field];
        const row = Array.isArray(value) ? value[0] : value;
        assert.equal(Object.hasOwn(row, 'user'), identity === 1, label);
        if (field.startsWith('transaction') && !field.startsWith('transaction_chain')) {
          for (const name of ['type', 'urgent', 'priority', 'input', 'output']) assert.equal(Object.hasOwn(row, name), identity === 1, label);
          assert.equal(Object.hasOwn(row.transaction_chain, 'user'), identity === 1, label);
        }
      }
      assert.equal(JSON.stringify(definition.session.userRows) === userRows, true, label);
      assert.equal(JSON.stringify(scenario.state) === state, true, label);
    }
    if (identity !== null) {
      const current = await scenario.dispatch(request('GET', '/v7.0/users/current', undefined, headers));
      assert.equal(current.status, 200, label);
      assert.equal(current.json.response.user.id, identity, label);
      const description = await scenario.dispatch(request('OPTIONS', '/v7.0/', undefined, headers));
      assert.equal(description.status, 200, label);
      const fields = description.json.response.resources.transaction.actions.show.output.parameters;
      assert.equal(Object.hasOwn(fields, 'type'), identity === 1, label);
      assert.equal(scenario.result().rejected, 0, label);
    }
  }
});

test('0194 transaction sidebar fallback retains identity validation and actual eighty/four-hundred bounds', async () => {
  const factories = require('./mock/scenarios/index.cjs');
  const definition = await factories.transactions();
  const scenario = new Scenario('transaction-sidebar-identities', definition);
  const { layout } = definition.fixtures.transactions;
  const owning = scenario.routes.find((route) => route.id === 'transaction.chains');
  const sidebar = scenario.routes.find((route) => route.id === 'session.sidebar');
  assert.deepEqual([owning.min, owning.max], [8, 80]);
  assert.deepEqual([sidebar.min, sidebar.max], [0, 400]);
  assert.equal(scenario.routes.filter((route) => route.id === 'session.sidebar').length, 1);
  assert.deepEqual(sidebar.query, { 'transaction_chain[limit]': '10' });
  const url = '/v7.0/transaction_chains?transaction_chain[limit]=10';
  const known = [
    [{ authorization: 'Bearer fixture-access-1' }, 1],
    [{ 'x-haveapi-oauth2-token': 'fixture-access-2' }, 2],
    [{ authorization: 'Bearer fixture-access-1', 'x-haveapi-oauth2-token': 'fixture-access-2' }, 1],
    [{ authorization: 'Bearer fixture-access-2', 'x-haveapi-oauth2-token': 'fixture-access-1' }, 2],
  ];
  const invalid = [{}, { authorization: '', 'x-haveapi-oauth2-token': '' }, { authorization: 'Bearer ' },
    { authorization: 'Bearer unknown-effective' }, { 'x-haveapi-oauth2-token': 'unknown-effective' },
    { authorization: 'Bearer unknown-effective', 'x-haveapi-oauth2-token': 'fixture-access-1' },
    { authorization: 'Basic unknown-effective', 'x-haveapi-oauth2-token': 'fixture-access-2' }];
  const reject = async (incoming) => {
    const before = scenario.result();
    const state = JSON.stringify(scenario.state);
    const users = JSON.stringify(definition.session.userRows);
    const reply = await scenario.dispatch(incoming);
    assert.equal(reply.status, 599);
    assert.deepEqual(reply.json, { status: false, message: 'Fixture request contract failed' });
    assert.deepEqual(scenario.result().counts, before.counts);
    assert.equal(scenario.result().rejected, before.rejected + 1);
    assert.equal(JSON.stringify(scenario.state) === state, true);
    assert.equal(JSON.stringify(definition.session.userRows) === users, true);
  };
  for (const headers of invalid) await reject(request('GET', url, undefined, headers));
  for (let index = 0; index < 80; index += 1) {
    const [headers, identity] = known[index % known.length];
    const reply = await scenario.dispatch(request('GET', url, undefined, headers));
    assert.equal(reply.status, 200);
    assert.equal(scenario.requests.at(-1).id, 'transaction.chains');
    const chains = reply.json.response.transaction_chains;
    assert.deepEqual(chains.map((chain) => chain.id), [layout.id, layout.transformId, 813, 811, 810]);
    for (const chain of chains) {
      assert.equal(Object.hasOwn(chain, 'user'), identity === 1);
    }
  }
  assert.equal(owning.count, 80);
  assert.equal(sidebar.count, 0);
  for (const headers of invalid) await reject(request('GET', url, undefined, headers));
  const valid = known[0][0];
  for (const incoming of [request('POST', url, {}, valid), request('GET', url + '&unknown=1', undefined, valid), request('GET', url, {}, valid)]) await reject(incoming);
  for (let index = 0; index < 400; index += 1) {
    const [headers] = known[index % known.length];
    const reply = await scenario.dispatch(request('GET', url, undefined, headers));
    assert.equal(reply.status, 200);
    assert.equal(scenario.requests.at(-1).id, 'session.sidebar');
    assert.deepEqual(reply.json.response, { transaction_chains: [], _meta: { total_count: 0 } });
  }
  assert.equal(owning.count, 80);
  assert.equal(sidebar.count, 400);
  await reject(request('GET', url, undefined, known[1][0]));
});

test('0204 DNS admin record zone is unowned while records and other zones retain their owners', async () => {
  const { networkingDns } = require('./mock/scenarios/networking-dns.cjs');
  const definition = networkingDns('dns');
  const { zones, records } = definition.fixtures.dns;
  assert.equal(zones.admin_record.id, 916);
  assert.equal(zones.admin_record.user, null);
  assert.equal(zones.admin_record.user_id, null);
  assert.equal(Object.keys(zones).length, 18);
  for (const [name, zone] of Object.entries(zones)) {
    if (name === 'admin_record') continue;
    assert.equal(zone.user.id, 2);
    assert.equal(zone.user_id, 2);
  }
  for (const [name, record] of Object.entries(records)) {
    assert.equal(record.user.id, 2);
    assert.equal(record.user_id, 2);
    if (name.startsWith('admin')) {
      assert.equal(record.dns_zone, zones.admin_record);
      assert.equal(record.dns_zone_id, 916);
      assert.equal(record.zoneId, 916);
    }
  }
  assert.equal(records.admin_edit.id, 1005);
  const scenario = new Scenario('0204-dns', withSession(definition));
  const headers = { authorization: 'Bearer fixture-access-1' };
  const listed = await scenario.dispatch(request('GET', '/v7.0/dns_zones?dns_zone[limit]=25&_meta[includes]=user', undefined, headers));
  assert.equal(listed.status, 200);
  assert.equal(listed.json.response._meta.total_count, 18);
  assert.deepEqual(listed.json.response.dns_zones.filter((zone) => zone.user === null).map((zone) => zone.id), [916]);
  assert.ok(listed.json.response.dns_zones.every((zone) => !Object.hasOwn(zone, 'user_id')));
  const zone = await scenario.dispatch(request('GET', '/v7.0/dns_zones/916', undefined, headers));
  assert.equal(zone.status, 200);
  assert.equal(zone.json.response.dns_zone.user, null);
  const rows = await scenario.dispatch(request('GET', '/v7.0/dns_records?dns_record[dns_zone]=916', undefined, headers));
  assert.equal(rows.status, 200);
  assert.deepEqual(rows.json.response.dns_records.map((record) => record.id), [1005, 1006, 1007, 1008]);
  assert.ok(rows.json.response.dns_records.every((record) => record.user.id === 2 && record.dns_zone.user === null));
  const record = await scenario.dispatch(request('GET', '/v7.0/dns_records/1005', undefined, headers));
  assert.equal(record.status, 200);
  assert.equal(record.json.response.dns_record.user.id, 2);
  assert.equal(record.json.response.dns_record.dns_zone.user, null);
  assert.deepEqual(record.json.response.dns_record._meta.path_params, [1005]);
  assert.equal(scenario.routes.find((route) => route.id === 'zone-916').max, 100);
  assert.equal(scenario.routes.find((route) => route.id === 'record-1005').min, 1);
  assert.equal(scenario.routes.find((route) => route.id === 'record-1005').max, 100);
  assert.equal(definition.session.actionsByRole.user.dns_server_zone.includes('create'), false);
  assert.equal(definition.session.actionsByRole.admin.dns_server_zone.includes('create'), true);
  const state = structuredClone(scenario.state);
  const counts = scenario.result().counts;
  for (const incoming of [
    request('POST', '/v7.0/dns_zones/916', {}, headers),
    request('GET', '/v7.0/dns_zones/916?unknown=1', undefined, headers),
    request('GET', '/v7.0/dns_records/1005', {}, headers),
    request('GET', '/v7.0/dns_records?dns_record[dns_zone]=999999', undefined, headers),
    request('POST', '/v7.0/dns_records', {}, headers),
    request('PUT', '/v7.0/dns_records/1001', {}, { authorization: 'Bearer fixture-access-2' }),
  ]) {
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    assert.deepEqual(scenario.result().counts, counts);
    assert.deepEqual(scenario.state, state);
  }
});

test('0204 self-service payment resource is presence-only with unchanged finite instructions and forbidden finance writes', async () => {
  const { usersSelfService } = require('./mock/scenarios/users-self-service.cjs');
  const definition = usersSelfService();
  assert.deepEqual(definition.session.actions.user_payment, []);
  assert.equal(definition.session.actionsByRole.user, definition.session.actions);
  assert.equal(definition.session.actionsByRole.admin, undefined);
  const resources = metadata({ role: 'user', actions: definition.session.actionsByRole.user }).response.resources;
  assert.deepEqual(resources.user_payment.actions, {});
  assert.deepEqual(resources.user_payment.resources, {});
  assert.ok(resources.user.actions.get_payment_instructions);
  assert.equal(resources.user.actions.index.input.parameters.monthly_payment, undefined);
  assert.ok(!definition.routes.some((route) => typeof route.path === 'string' && route.path.startsWith('/v7.0/user_payments')));
  const scenario = new Scenario('0204-payment', withSession(definition));
  const route = scenario.routes.find((row) => row.id === 'payment-instructions');
  assert.equal(route.method, 'GET');
  assert.equal(route.path, '/v7.0/users/2/get_payment_instructions');
  assert.equal(route.min, 1);
  assert.equal(route.max, 120);
  const headers = { authorization: 'Bearer fixture-access-2' };
  const reply = await scenario.dispatch(request('GET', route.path, undefined, headers));
  assert.equal(reply.status, 200);
  assert.equal(reply.json.response.user.instructions, definition.fixtures.user.selfService.paymentInstructions);
  assert.deepEqual(reply.json.response._meta.path_params, [2]);
  const state = structuredClone(scenario.state);
  const counts = scenario.result().counts;
  for (const incoming of [
    request('GET', route.path + '?unknown=1', undefined, headers),
    request('GET', route.path, {}, headers),
    request('POST', route.path, {}, headers),
    request('GET', '/v7.0/users/3/get_payment_instructions', undefined, headers),
    request('GET', '/v7.0/user_payments', undefined, headers),
    request('POST', '/v7.0/user_payments', { user_payment: { user: 2, amount: 100 } }, headers),
    request('PUT', '/v7.0/user_payments/1', { user_payment: { amount: 100 } }, headers),
    request('PUT', '/v7.0/users/2', { user: { monthly_payment: 0 } }, headers),
  ]) {
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    assert.deepEqual(scenario.result().counts, counts);
    assert.deepEqual(scenario.state, state);
  }
});

test('0205 logout footer adds only the exact login/logout tuple with unchanged strict contract', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const good = adminHelpViewUrl('login', 'logout');
  const scenario = new Scenario('0205-logout-footer', adminCluster());
  const state = structuredClone(scenario.state);
  const route = scenario.routes.find((row) => row.id === 'cluster.help-view');
  assert.equal(route.min, 1);
  assert.equal(route.max, 122);
  assert.equal(route.body, null);
  const response = await scenario.dispatch(request('GET', good, undefined,
    { authorization: 'Bearer fixture-access-1' }));
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.response.help_boxes, []);
  assert.equal(response.json.response._meta.total_count, 0);
  assert.equal(scenario.result().counts[route.id], 1);
  assert.equal(scenario.result().counts['cluster.help'], 0);
  assert.deepEqual(scenario.state, state);
  const changed = (key, value) => {
    const url = new URL(good, 'http://fixture.invalid');
    url.searchParams.set(key, value);
    return url.pathname + url.search;
  };
  const negatives = [
    ['GET', adminHelpViewUrl('login')], ['GET', adminHelpViewUrl('login', '')],
    ['GET', adminHelpViewUrl('login', 'login')], ['GET', adminHelpViewUrl('about', 'logout')],
    ['GET', adminHelpViewUrl('unlisted', 'logout')], ['POST', good], ['GET', good, {}],
    ['GET', good, undefined, {}],
    ['GET', good, undefined, { authorization: 'Bearer fixture-access-2' }],
    ['GET', changed('help_box[view]', 'false')], ['GET', changed('help_box[limit]', '111')],
    ['GET', changed('extra', 'unexpected')],
  ];
  for (const [method, url, body, headers = { authorization: 'Bearer fixture-access-1' }] of negatives) {
    const rejected = new Scenario('0205-logout-negative', adminCluster());
    const before = structuredClone(rejected.state);
    assert.equal((await rejected.dispatch(request(method, url, body, headers))).status, 599);
    assert.equal(rejected.result().counts['cluster.help-view'], 0);
    assert.equal(rejected.result().counts['cluster.help'], 0);
    assert.deepEqual(rejected.state, before);
  }
});

test('0205 user-data create and edit accept only the exact authored CRLF wire content', async () => {
  const { miscPages } = require('./mock/scenarios/misc-pages.cjs');
  const content = "#!/bin/sh\r\nprintf 'webui misc user data\\n' > /root/webui-misc.txt\r\n";
  const label = 'Webui Misc User Data mivtest';
  const headers = { authorization: 'Bearer fixture-access-2' };
  const body = (edited, script = content) => ({ vps_user_data: { label: edited ? `${label} Edited` : label,
    format: 'script', content: script } });
  const create = (scenario) => scenario.dispatch(request('POST', '/v7.0/vps_user_data', body(false), headers));
  const definition = miscPages();
  const scenario = new Scenario('0205-userdata', definition);
  assert.equal((await create(scenario)).status, 200);
  assert.equal(definition.state.data.length, 1);
  assert.equal(definition.state.data[0].id, 703);
  assert.equal(definition.state.data[0].user.id, 2);
  assert.equal(definition.state.data[0].content, content);
  assert.equal((await scenario.dispatch(request('PUT', '/v7.0/vps_user_data/703', body(true), headers))).status, 200);
  assert.equal(definition.state.data[0].label, `${label} Edited`);
  assert.equal(definition.state.data[0].content, content);
  assert.equal(scenario.result().counts['userdata.create'], 1);
  assert.equal(scenario.result().counts['userdata.edit'], 1);
  for (const id of ['userdata.create', 'userdata.edit']) {
    const route = scenario.routes.find((row) => row.id === id);
    assert.equal(route.min, 1);
    assert.equal(route.max, 1);
  }
  const invalid = [content.replaceAll('\r\n', '\n'), content.replaceAll('\r\n', '\r'),
    content.replace('\r\n', '\n'), content.slice(0, -2), content.replace('printf', 'echo'),
    content.replace('\\n', '\n')];
  for (const edited of [false, true]) {
    for (const script of invalid) {
      const negative = new Scenario('0205-userdata-content-negative', miscPages());
      if (edited) assert.equal((await create(negative)).status, 200);
      const before = structuredClone(negative.state);
      const id = edited ? 'userdata.edit' : 'userdata.create';
      assert.equal((await negative.dispatch(request(edited ? 'PUT' : 'POST',
        edited ? '/v7.0/vps_user_data/703' : '/v7.0/vps_user_data', body(edited, script), headers))).status, 599);
      assert.equal(negative.result().counts[id], 0);
      assert.deepEqual(negative.state, before);
    }
  }
  for (const changed of [
    { ...body(false).vps_user_data, user: 2 },
    { ...body(false).vps_user_data, format: 'cloud-config' },
    { ...body(false).vps_user_data, label: 'unlisted' },
  ]) {
    const negative = new Scenario('0205-userdata-fields-negative', miscPages());
    assert.equal((await negative.dispatch(request('POST', '/v7.0/vps_user_data',
      { vps_user_data: changed }, headers))).status, 599);
    assert.equal(negative.result().counts['userdata.create'], 0);
    assert.deepEqual(negative.state.data, []);
  }
});

test('0206 readonly role copies retain canonical rows and pre-count identity/query/body bounds', async () => {
  const { navigationReadonly } = require('./mock/scenarios/navigation-readonly.cjs');
  const cases = [
    ['chain.list', '/v7.0/transaction_chains?transaction_chain[limit]=25&_meta[includes]=user', 'transaction_chains'],
    ['chain.show', '/v7.0/transaction_chains/701?_meta[includes]=user,user_session', 'transaction_chain'],
    ['transaction.list', '/v7.0/transactions?transaction[limit]=100&transaction[transaction_chain]=701&_meta[includes]=user,node', 'transactions'],
  ];
  const transactionOmissions = ['user', 'type', 'priority', 'urgent', 'input', 'output'];
  for (const [id, url, namespace] of cases) {
    const definition = navigationReadonly();
    const admin = new Scenario('readonly-admin', withSession(definition));
    const member = new Scenario('readonly-member', withSession(definition));
    const row = (response) => Array.isArray(response.json.response[namespace]) ? response.json.response[namespace][0] : response.json.response[namespace];
    const canonical = row(await admin.dispatch(request('GET', url, undefined, { authorization: 'Bearer fixture-access-1' })));
    assert.ok(canonical.user);
    const first = await member.dispatch(request('GET', url, undefined, { 'x-haveapi-oauth2-token': 'fixture-access-2' }));
    const second = await member.dispatch(request('GET', url, undefined, { authorization: 'Bearer fixture-access-2', 'x-haveapi-oauth2-token': 'fixture-access-1' }));
    assert.equal(first.status, 200); assert.equal(second.status, 200);
    const projected = row(first), repeated = row(second);
    assert.notEqual(projected, repeated);
    if (id === 'transaction.list') {
      const { user, type, priority, urgent, input, output, ...expected } = canonical;
      const { user: chainUser, ...nested } = expected.transaction_chain;
      assert.deepEqual(projected, { ...expected, transaction_chain: nested });
      assert.notEqual(projected.transaction_chain, repeated.transaction_chain);
      for (const field of transactionOmissions) assert.ok(!Object.hasOwn(projected, field));
      assert.ok(!Object.hasOwn(projected.transaction_chain, 'user'));
    } else {
      const { user, ...expected } = canonical;
      assert.deepEqual(projected, expected);
    }
    const retained = await admin.dispatch(request('GET', url, undefined, { authorization: 'Bearer fixture-access-1', 'x-haveapi-oauth2-token': 'fixture-access-2' }));
    assert.equal(retained.status, 200); assert.strictEqual(row(retained), canonical);
    const maximum = id === 'chain.list' ? 8 : 2;
    for (let count = 2; count < maximum; count++) assert.equal((await member.dispatch(request('GET', url, undefined, { authorization: 'Bearer fixture-access-2' }))).status, 200);
    assert.equal((await member.dispatch(request('GET', url, undefined, { authorization: 'Bearer fixture-access-2' }))).status, 599);
    assert.equal(member.result().counts[id], maximum);
    for (const headers of [{}, { authorization: 'Bearer unknown' }, { 'x-haveapi-oauth2-token': 'unknown' }, { authorization: 'Bearer unknown', 'x-haveapi-oauth2-token': 'fixture-access-1' }]) {
      const rejected = new Scenario('readonly-identity', withSession(navigationReadonly()));
      assert.equal((await rejected.dispatch(request('GET', url, undefined, headers))).status, 599);
      assert.equal(rejected.result().counts[id], 0);
    }
    for (const [method, target, body] of [
      ['GET', url + '&unknown=1'], ['GET', url.replace(/_meta\[includes\]=[^&]+/, '_meta[includes]=unknown')],
      ['GET', url, {}], ['POST', url],
    ]) {
      const rejected = new Scenario('readonly-strict', withSession(navigationReadonly()));
      assert.equal((await rejected.dispatch(request(method, target, body, { authorization: 'Bearer fixture-access-2' }))).status, 599);
      assert.equal(rejected.result().counts[id], 0);
    }
  }
  const sidebar = new Scenario('readonly-sidebar', withSession(navigationReadonly()));
  assert.equal((await sidebar.dispatch(request('GET', '/v7.0/transaction_chains?transaction_chain[limit]=10', undefined, { authorization: 'Bearer fixture-access-2' }))).status, 200);
  assert.equal(sidebar.result().counts['chain.list'], 0); assert.equal(sidebar.result().counts['session.sidebar'], 1);
  for (const action of ['index', 'show']) {
    const output = metadata({ role: 'user', actions: { transaction_chain: [action], transaction: [action] } }).response.resources;
    assert.ok(!Object.hasOwn(output.transaction_chain.actions[action].output.parameters, 'user'));
    for (const field of transactionOmissions) assert.ok(!Object.hasOwn(output.transaction.actions[action].output.parameters, field));
  }
});

test('snapshot removal preview is admin-only, finite and cannot submit the destructive action', async () => {
  const { storage } = require('./mock/scenarios/storage.cjs');
  const definition = storage();
  for (const role of ['user', 'admin']) {
    for (const language of ['en', 'cs']) {
      const projected = metadata({ role, language, actions: definition.session.actionsByRole[role] }).response.resources.dataset.actions;
      for (const action of ['preview_snapshot_removal', 'remove_snapshots']) {
        assert.equal(Object.hasOwn(projected, action), role === 'admin');
        if (role === 'admin') assert.equal(projected[action].method, 'POST');
      }
      if (role === 'admin') {
        const preview = projected.preview_snapshot_removal;
        assert.equal(preview.output.layout, 'hash_list');
        assert.equal(preview.output.namespace, 'snapshots');
        assert.deepEqual(Object.keys(preview.output.parameters).sort(), ['created_at', 'dataset_id', 'dataset_name', 'id', 'label']);
        assert.equal(preview.meta.global.output.parameters.manifest_digest.type, 'String');
        assert.equal(preview.meta.global.output.parameters.plans_to_disable.type, 'Integer');
      }
    }
  }
  const scenario = new Scenario('storage-removal', definition);
  const member = { authorization: 'Bearer fixture-access-2' };
  const admin = { authorization: 'Bearer fixture-access-1' };
  const body = { dataset: { recursive: false, disable_plans: true } };
  const url = '/v7.0/datasets/102/preview_snapshot_removal';
  const beforeReads = structuredClone(scenario.state);
  // Three member snapshot forms, then four variants with two admin editor
  // renders each; both the editor and DisableBackups form read the dataset.
  for (let count = 0; count < 3; count++) assert.equal((await scenario.dispatch(request('GET', '/v7.0/datasets/102', undefined, member))).status, 200);
  for (let count = 0; count < 16; count++) assert.equal((await scenario.dispatch(request('GET', '/v7.0/datasets/102', undefined, admin))).status, 200);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/datasets/102', undefined, admin))).status, 599);
  assert.equal(scenario.result().counts['storage.read.dataset.102'], 19);
  assert.deepEqual(scenario.state, beforeReads);
  assert.equal((await scenario.dispatch(request('POST', '/v7.0/datasets/102/snapshots', { snapshot: { label: 'Webui user snapshot create' } }, member))).status, 200);
  const before = structuredClone(scenario.state);
  for (const incoming of [
    request('POST', url, body, member),
    request('POST', url, { dataset: { recursive: 'false', disable_plans: true } }, admin),
    request('POST', url + '?extra=1', body, admin),
    request('POST', '/v7.0/datasets/102/remove_snapshots', { dataset: { ...body.dataset, manifest_digest: 'v3:' + 'a'.repeat(64) } }, admin),
  ]) assert.equal((await scenario.dispatch(incoming)).status, 599);
  for (const recursive of [false, false, true, true]) {
    const reply = await scenario.dispatch(request('POST', url, { dataset: { recursive, disable_plans: true } }, admin));
    assert.equal(reply.status, 200);
    const preview = reply.json.response;
    assert.match(preview._meta.manifest_digest, /^v3:[a-f0-9]{64}$/);
    assert.equal(preview._meta.plans_to_disable, 0);
    assert.equal(preview.snapshots.length, recursive ? 2 : 1);
    assert.deepEqual(Object.keys(preview.snapshots[0]).sort(), ['created_at', 'dataset_id', 'dataset_name', 'id', 'label']);
    assert.equal(preview.snapshots[0].id, 307);
    assert.equal(preview.snapshots[0].dataset_name, 'fixture-snapshot-create');
    assert.equal(preview.snapshots[0].label, 'Webui user snapshot create');
    if (recursive) {
      assert.equal(preview.snapshots[1].dataset_id, 110);
      assert.equal(preview.snapshots[1].dataset_name, 'fixture-snapshot-create/child');
      assert.equal(preview.snapshots[1].label, 'Child snapshot');
    }
    assert.equal(Object.hasOwn(preview, 'dataset'), false);
    assert.deepEqual(scenario.state, before);
    assert.equal(scenario.result().counts['storage.mutate.snapshot.create'], 1);
  }
  assert.equal((await scenario.dispatch(request('POST', url, body, admin))).status, 599);
  assert.equal(scenario.result().counts['storage.preview.removal.root'], 2);
  assert.equal(scenario.result().counts['storage.preview.removal.recursive'], 2);
  assert.equal(scenario.result().counts['storage.mutate.removal'], 0);
  assert.deepEqual(scenario.state, before);
});

test('0206 storage admin preference sequence is typed, finite and separate from storage effects', async () => {
  const { storage } = require('./mock/scenarios/storage.cjs');
  const definition = storage(), scenario = new Scenario('storage-preference', withSession(definition));
  assert.deepEqual(definition.session.actionsByRole.user.language, ['show']);
  assert.deepEqual(definition.session.actionsByRole.user.user, ['show']);
  for (const language of ['en', 'cs']) {
    const projected = metadata({ role: 'admin', language, actions: definition.session.actionsByRole.admin }).response.resources;
    assert.equal(projected.language.actions.index.method, 'GET'); assert.equal(projected.user.actions.update.method, 'PUT');
  }
  const headers = { authorization: 'Bearer fixture-access-1' };
  const storageCounts = () => Object.fromEntries(Object.entries(scenario.result().counts).filter(([id]) => id.startsWith('storage.mutate.')));
  const before = storageCounts();
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/languages', undefined, headers))).status, 200);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/languages', undefined, headers))).status, 200);
  for (let index = 0; index < 2; index++) assert.equal((await scenario.dispatch(request('GET', '/v7.0/languages', undefined, { authorization: 'Bearer fixture-access-2' }))).status, 200);
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/languages', undefined, { authorization: 'Bearer fixture-access-2' }))).status, 599);
  assert.equal(scenario.result().counts['storage.bootstrap.member-languages'], 2);
  for (const [index, language] of [1, 2, 1, 1, 2, 1, 2, 1].entries()) {
    const list = await scenario.dispatch(request('GET', '/v7.0/languages', undefined, headers));
    assert.equal(list.status, 200); assert.deepEqual(list.json.response.languages.map(row => row.id), [1, 2]);
    const own = await scenario.dispatch(request('GET', '/v7.0/users/1', undefined, headers));
    assert.equal(own.status, 200); assert.strictEqual(own.json.response.user, definition.session.userRows[1]);
    const saved = await scenario.dispatch(request('PUT', '/v7.0/users/1', { user: { language } }, headers));
    assert.equal(saved.status, 200); assert.strictEqual(saved.json.response.user, definition.session.userRows[1]);
    assert.equal(scenario.result().counts[`storage.preference.language-${index}`], 1);
    const current = await scenario.dispatch(request('GET', '/v7.0/users/current', undefined, headers));
    assert.equal(current.json.response.user.language.id, language);
    assert.deepEqual(current.json.response.user.language._meta.path_params, [language]);
    assert.equal(current.json.response.user.language.code, language === 1 ? 'en' : 'cs');
  }
  assert.equal(scenario.result().counts['storage.preference.languages'], 10);
  assert.equal(scenario.result().counts['storage.preference.admin'], 8);
  assert.deepEqual(storageCounts(), before);
  assert.ok(!scenario.result().missing.some(row => row.id.startsWith('storage.preference.')));
  for (const [method, url, body] of [['GET', '/v7.0/languages'], ['GET', '/v7.0/users/1'], ['PUT', '/v7.0/users/1', { user: { language: 1 } }]]) assert.equal((await scenario.dispatch(request(method, url, body, headers))).status, 599);
  for (const rejectedHeaders of [{}, { authorization: 'Bearer unknown' }, { 'x-haveapi-oauth2-token': 'fixture-access-1' }]) {
    const rejected = new Scenario('storage-bootstrap-identity', withSession(storage()));
    assert.equal((await rejected.dispatch(request('GET', '/v7.0/languages', undefined, rejectedHeaders))).status, 599);
    assert.equal(rejected.result().counts['storage.preference.languages'], 0);
    assert.equal(rejected.result().counts['storage.bootstrap.member-languages'], 0);
  }
  for (const [method, url, body, identity] of [
    ['PUT', '/v7.0/users/1', { user: { language: 2 } }, 1],
    ['PUT', '/v7.0/users/1', { user: { language: '1' } }, 1],
    ['PUT', '/v7.0/users/1', { user: { language: 1, login: 'changed' } }, 1],
    ['PUT', '/v7.0/users/1?unknown=1', { user: { language: 1 } }, 1],
    ['POST', '/v7.0/users/1', { user: { language: 1 } }, 1],
    ['PUT', '/v7.0/users/2', { user: { language: 1 } }, 1],
    ['PUT', '/v7.0/users/1', { user: { language: 1 } }, 2],
    ['GET', '/v7.0/languages', undefined, 3], ['GET', '/v7.0/users/1', undefined, 2],
    ['GET', '/v7.0/languages?unknown=1', undefined, 1], ['GET', '/v7.0/users/1', {}, 1],
  ]) {
    const rejected = new Scenario('storage-preference-negative', withSession(storage()));
    assert.equal((await rejected.dispatch(request(method, url, body, { authorization: `Bearer fixture-access-${identity}` }))).status, 599);
    assert.ok(Object.entries(rejected.result().counts).filter(([id]) => (id.startsWith('storage.preference.') || id.startsWith('storage.bootstrap.'))).every(([, count]) => count === 0));
    assert.equal(rejected.state.snapshots.length, definition.state.snapshots.length);
  }
});

{
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = __dirname;
const { Scenario } = require(path.join(root, 'mock-api.cjs'));
const { wire } = require(path.join(root, 'mock/http.cjs'));
const factories = require(path.join(root, 'mock/scenarios/index.cjs'));
const reads = (scenario, url, headers = {authorization: 'Bearer fixture-access-2'}, extra = {}) => scenario.dispatch({method: 'GET', url, headers, rawBody: '', ...extra});
async function fresh(name) { const definition = await factories[name](); return {definition, scenario: new Scenario(name, definition)}; }
const six = ['in_rescue_mode', 'autostart_enable', 'autostart_priority', 'map_mode', 'info', 'cpu_limit'];
const cases = [
 ['vps-lifecycle', 'webui-vps', false, false, 10240],
 ['vps-admin-core', 'webui-admin-saved', true, true, 1024],
 ['vps-admin-ops', 'webui-admin-chown', true, false, 1024],
 ['vps-user-ops', 'webui-clone-src', false, false, 1024],
 ['vps-user-core', 'webui-saved', false, true, 10240],
];
async function createFirst(scenario, entry) {
 const [name, prefix, admin, saved, diskspace] = entry;
 const vps = {hostname: prefix+'-focused0207', os_template:31, cpu:1, memory:1024, swap:0, diskspace, ipv4:0, ipv4_private:0, ipv6:0};
 if(admin)Object.assign(vps,{user:2,node:13,start:name==='vps-admin-core',info:name==='vps-admin-core'?'Webui admin create saved user data':''});
 else Object.assign(vps,{location:12,user_namespace_map:111});
 if(saved)vps.vps_user_data=202;
 const reply=await scenario.dispatch({method:'POST',url:'/v7.0/vpses',headers:{'content-type':'application/json',authorization:'Bearer fixture-access-'+(admin?1:2)},rawBody:JSON.stringify({vps})});
 assert.equal(reply.status,200);assert.equal(scenario.requests.at(-1).id,'create-401');
}

test('0207 auth admin MFA count reads retain exact roles, requests and single-use bounds', async () => {
 for (const [id,resource,namespace] of [['auth.user-totp-count','totp_devices','totp_device'],['auth.user-webauthn-count','webauthn_credentials','webauthn_credential']]) {
  const {definition,scenario}=await fresh('auth');
  assert.deepEqual(definition.session.actionsByRole.admin['user.'+(resource==='totp_devices'?'totp_device':'webauthn_credential')],['index']);
  assert.equal(definition.session.actionsByRole.user['user.'+(resource==='totp_devices'?'totp_device':'webauthn_credential')],undefined);
  const query = {[namespace+'[enabled]']:'true',[namespace+'[limit]']:'0','_meta[count]':'true'};
  const url='/v7.0/users/2/'+resource+'?'+new URLSearchParams(query);
  const route=scenario.routes.find(r=>r.id===id);assert.equal(route.min,1);assert.equal(route.max,1);
  const rejected=[
   {headers:{}},{headers:{authorization:'Bearer fixture-access-2'}},{headers:{authorization:'Bearer unknown','x-haveapi-oauth2-token':'fixture-access-1'}},
   {url:url.replace('/users/2/','/users/3/')},
   {url:'/v7.0/users/2/'+resource+'?'+new URLSearchParams({...query,[namespace+'[enabled]']:'false'})},
   {url:'/v7.0/users/2/'+resource+'?'+new URLSearchParams({...query,[namespace+'[limit]']:'1'})},
   {url:url+'&extra=1'}, {rawBody:'{}',headers:{authorization:'Bearer fixture-access-1','content-type':'application/json'}}, {method:'POST'},
  ];
  for(const bad of rejected){
   const before=structuredClone(scenario.result().counts);const state=structuredClone(definition.state);
   const reply=await reads(scenario,bad.url||url,{authorization:'Bearer fixture-access-1'},bad);
   assert.equal(reply.status,599);assert.deepEqual(scenario.result().counts,before);assert.deepEqual(definition.state,state);
  }
  const good=await reads(scenario,url,{authorization:'Bearer fixture-access-1'});assert.equal(good.status,200);
  assert.deepEqual(good.json.response[resource],[]);assert.equal(good.json.response._meta.total_count,0);assert.equal(route.count,1);
  assert.equal((await reads(scenario,url,{authorization:'Bearer fixture-access-1'})).status,599);assert.equal(route.count,1);
 }
});

test('0207 five VPS factories keep canonical/admin rows and guard fresh member show/index wire before counts', async () => {
 for(const entry of cases){
  const {definition,scenario}=await fresh(entry[0]);await createFirst(scenario,entry);
  assert.deepEqual(definition.state.created,[401]);assert.deepEqual(definition.state.mutations,['create-401']);
  for(const role of ['user','admin'])assert.ok(definition.session.actionsByRole[role].ip_address.includes('index'));
  const canonical=structuredClone(definition.state.rows[401]);six.forEach(key=>assert.ok(Object.hasOwn(canonical,key)));
  for(const url of ['/v7.0/vpses?'+new URLSearchParams({'vps[limit]':'25'}),'/v7.0/vpses/401']){
   assert.equal(scenario.routes.filter(r=>r.method==='GET'&&r.path===new URL(url,'http://fixture.invalid').pathname).length,1,'no identity-bypassing overlap');
   const headers=[{}, {authorization:'Bearer unknown'}, {authorization:'Bearer unknown','x-haveapi-oauth2-token':'fixture-access-1'}, {'x-haveapi-oauth2-token':'unknown'}, {authorization:'Bearer fixture-access-4'}];
   for(const h of headers){const before=structuredClone(scenario.result().counts);const state=structuredClone(definition.state);assert.equal((await reads(scenario,url,h)).status,599);assert.deepEqual(scenario.result().counts,before);assert.deepEqual(definition.state,state);}
   for(const h of [{authorization:'Bearer fixture-access-2'}, {authorization:'Bearer fixture-access-3'}, {'x-haveapi-oauth2-token':'fixture-access-2'}, {authorization:'Bearer fixture-access-2','x-haveapi-oauth2-token':'fixture-access-1'}, {authorization:'Bearer ','x-haveapi-oauth2-token':'fixture-access-3'}]){
    const reply=await reads(scenario,url,h);assert.equal(reply.status,200);const row=reply.json.response.vps||reply.json.response.vpses[0];
    const expected={...canonical};six.forEach(key=>delete expected[key]);assert.deepEqual(row,wire(expected));assert.deepEqual(definition.state.rows[401],canonical);
   }
   const admin=await reads(scenario,url,{authorization:'Bearer fixture-access-1','x-haveapi-oauth2-token':'unknown'});assert.equal(admin.status,200);assert.deepEqual(admin.json.response.vps||admin.json.response.vpses[0],wire(canonical));
  }
 }
});

test('0207 user-core exact returned IP/host tuples remain empty through the unchanged3402 attach cycle', async () => {
 const {definition,scenario}=await fresh('vps-user-core');
 const routeTuple=id=>({'ip_address[network_interface]':String(id),'ip_address[order]':'interface','_meta[includes]':'network'});
 const hostTuple=id=>({'host_ip_address[network_interface]':String(id),'host_ip_address[assigned]':'true','host_ip_address[order]':'interface','_meta[includes]':'ip_address__network'});
 for(const [pathName,namespace,tuple] of [['ip_addresses','ip_address',routeTuple],['host_ip_addresses','host_ip_address',hostTuple]]){
  const route=scenario.routes.find(r=>r.id===(namespace==='ip_address'?'route.list':'host-addresses'));assert.equal(route.min,0);assert.equal(route.max,namespace==='ip_address'?300:7601);
  for(const id of [3401,3403]){
   const base=tuple(id);
   const variants=[{...base,[namespace+'[network_interface]']:'3404'},{...base,[namespace+'[order]']:'other'},{...base,'_meta[includes]':'user'}, {...base,extra:'1'}, {...base,[namespace+'[vps]']:'401'}, {...base,[namespace+'[role]']:'public_access'}];
   for(const key of Object.keys(base).filter(k=>k!==namespace+'[network_interface]')){const q={...base};delete q[key];variants.push(q);}
   if(namespace==='host_ip_address')variants.push({...base,'host_ip_address[assigned]':'false'});
   for(const q of variants){const before=structuredClone(scenario.result().counts),state=structuredClone(definition.state);assert.equal((await reads(scenario,'/v7.0/'+pathName+'?'+new URLSearchParams(q))).status,599);assert.deepEqual(scenario.result().counts,before);assert.deepEqual(definition.state,state);}
  }
 }
 const write=async(id,pathName,body)=>{const reply=await scenario.dispatch({method:'POST',url:'/v7.0/'+pathName,headers:{'content-type':'application/json'},rawBody:JSON.stringify(body)});assert.equal(reply.status,200);assert.equal(scenario.requests.at(-1).id,id);};
 for(const phase of ['initial','route','host','unhost','unroute']){
  if(phase==='route')await write('route.add','ip_addresses/901/assign',{ip_address:{network_interface:3402}});
  if(phase==='host')await write('host.add','host_ip_addresses/902/assign',{});
  if(phase==='unhost')await write('host.remove','host_ip_addresses/902/free',{});
  if(phase==='unroute')await write('route.remove','ip_addresses/901/free',{});
  for(const [pathName,tuple]of [['ip_addresses',routeTuple],['host_ip_addresses',hostTuple]]){
   for(const id of [3401,3403]){const before=structuredClone(definition.state);const reply=await reads(scenario,'/v7.0/'+pathName+'?'+new URLSearchParams(tuple(id)));assert.equal(reply.status,200);assert.deepEqual(reply.json.response[pathName],[]);assert.deepEqual(definition.state,before);}
   const own=await reads(scenario,'/v7.0/'+pathName+'?'+new URLSearchParams(tuple(3402)));assert.equal(own.status,200);
   assert.equal(own.json.response[pathName].length,pathName==='ip_addresses'?(definition.state.routeAttached?1:0):(definition.state.hostAttached?1:0));
  }
 }
 assert.deepEqual(definition.state.mutations,['route.add','host.add','host.remove','route.remove']);
});


test('0207 available IPv4 host tuples admit only two exact roles and never share3402 attachments', async () => {
 const {definition,scenario}=await fresh('vps-user-core');
 const query=(id,role)=>({'_meta[includes]':'ip_address','host_ip_address[version]':'4','host_ip_address[network_interface]':String(id),'host_ip_address[assigned]':'false','host_ip_address[role]':role,'host_ip_address[limit]':'25'});
 for(const id of [3401,3403])for(const role of ['public_access','private_access']){
  const base=query(id,role);const variants=[];
  for(const key of Object.keys(base)){const bad={...base};delete bad[key];if(key!=='host_ip_address[network_interface]')variants.push(bad);}
  for(const [key,value]of [['host_ip_address[network_interface]','3404'],['host_ip_address[version]','6'],['host_ip_address[assigned]','true'],['host_ip_address[role]','other'],['host_ip_address[limit]','1'],['_meta[includes]','ip_address__network'],['host_ip_address[order]','interface'],['extra','1'],['host_ip_address[vps]','401'],['host_ip_address[user]','2'],['host_ip_address[location]','12']])variants.push({...base,[key]:value});
  for(const values of variants){const before=structuredClone(scenario.result().counts),state=structuredClone(definition.state);assert.equal((await reads(scenario,'/v7.0/host_ip_addresses?'+new URLSearchParams(values))).status,599);assert.deepEqual(scenario.result().counts,before);assert.deepEqual(definition.state,state);}
 }
 const write=async(id,url,body)=>{const response=await scenario.dispatch({method:'POST',url,headers:{'content-type':'application/json'},rawBody:JSON.stringify(body)});assert.equal(response.status,200);assert.equal(scenario.requests.at(-1).id,id);};
 for(const phase of ['initial','route','host','unhost','unroute']){
  if(phase==='route')await write('route.add','/v7.0/ip_addresses/901/assign',{ip_address:{network_interface:3402}});
  if(phase==='host')await write('host.add','/v7.0/host_ip_addresses/902/assign',{});
  if(phase==='unhost')await write('host.remove','/v7.0/host_ip_addresses/902/free',{});
  if(phase==='unroute')await write('route.remove','/v7.0/ip_addresses/901/free',{});
  for(const id of [3401,3403])for(const role of ['public_access','private_access']){const before=structuredClone(definition.state);const reply=await reads(scenario,'/v7.0/host_ip_addresses?'+new URLSearchParams(query(id,role)));assert.equal(reply.status,200);assert.deepEqual(reply.json.response.host_ip_addresses,[]);assert.deepEqual(definition.state,before);}
  const own=await reads(scenario,'/v7.0/host_ip_addresses?'+new URLSearchParams({'host_ip_address[network_interface]':'3402','host_ip_address[assigned]':'true','host_ip_address[order]':'interface','_meta[includes]':'ip_address__network'}));assert.equal(own.status,200);assert.equal(own.json.response.host_ip_addresses.length,definition.state.hostAttached?1:0);
 }
 assert.deepEqual(definition.state.mutations,['route.add','host.add','host.remove','route.remove']);assert.equal(scenario.routes.find(r=>r.id==='host-addresses').max,7601);
});

}


test('0208 UserTop is an exact single admin aggregate read with guards before exhaustion', async () => {
  const { networkingDns } = require('./mock/scenarios/networking-dns.cjs');
  const base = '/v7.0/network_interface_accountings/user_top';
  const query = { '_meta[includes]': 'user', 'network_interface_accounting[limit]': '25', 'network_interface_accounting[year]': '2026', 'network_interface_accounting[month]': '11' };
  const url = (values = query) => base + '?' + new URLSearchParams(values);
  const headers = { authorization: 'Bearer fixture-access-1' };
  const invalid = [
    request('GET', url()),
    request('GET', url(), undefined, { authorization: 'Bearer fixture-access-2' }),
    request('GET', url(), undefined, { authorization: 'Bearer fixture-access-999' }),
    request('GET', url(), undefined, { 'x-haveapi-oauth2-token': 'fixture-access-1' }),
    request('POST', url(), undefined, headers),
    request('PUT', url(), undefined, headers),
    request('DELETE', url(), undefined, headers),
    request('GET', base + '/?' + new URLSearchParams(query), undefined, headers),
    request('GET', base, undefined, headers),
    request('GET', url(), {}, headers),
    request('GET', url(), null, headers),
  ];
  for (const [key, wrong] of Object.entries({ '_meta[includes]': 'user,node', 'network_interface_accounting[limit]': '26', 'network_interface_accounting[year]': '2025', 'network_interface_accounting[month]': '12' })) {
    const missing = { ...query }; delete missing[key];
    invalid.push(request('GET', url(missing), undefined, headers));
    invalid.push(request('GET', url({ ...query, [key]: wrong }), undefined, headers));
  }
  for (const [key, value] of Object.entries({ '_meta[count]': 'true', 'network_interface_accounting[from_id]': '0', 'network_interface_accounting[from_bytes]': '3072', 'network_interface_accounting[node]': '13', unrelated: '1' })) {
    invalid.push(request('GET', url({ ...query, [key]: value }), undefined, headers));
  }
  for (const incoming of invalid) {
    const scenario = new Scenario('0208-top-negative', withSession(networkingDns('networking')));
    const before = scenario.result().counts;
    const state = structuredClone(scenario.state);
    assert.equal(before['accounting-user-top'], 0);
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    assert.deepEqual(scenario.result().counts, before);
    assert.deepEqual(scenario.state, state);
  }
  const definition = networkingDns('networking');
  const scenario = new Scenario('0208-top-positive', withSession(definition));
  const before = scenario.result().counts;
  const state = structuredClone(scenario.state);
  const route = scenario.routes.find((row) => row.id === 'accounting-user-top');
  assert.equal(route.min, 1);
  assert.equal(route.max, 1);
  const response = await scenario.dispatch(request('GET', url(), undefined, headers));
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.response._meta, {});
  const rows = response.json.response.network_interface_accountings;
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['bytes', 'bytes_in', 'bytes_out', 'month', 'packets', 'packets_in', 'packets_out', 'user', 'year']);
  assert.equal(rows[0].user.id, 2);
  assert.equal(rows[0].user._meta.resolved, true);
  for (const [name, value] of Object.entries({ year: 2026, month: 11, bytes: 3072, bytes_in: 1024, bytes_out: 2048, packets: 30, packets_in: 10, packets_out: 20 })) {
    assert.equal(rows[0][name], value);
    assert.ok(Number.isSafeInteger(rows[0][name]));
  }
  assert.deepEqual(scenario.result().counts, { ...before, 'accounting-user-top': 1 });
  assert.equal((await scenario.dispatch(request('GET', url(), undefined, headers))).status, 599);
  assert.deepEqual(scenario.result().counts, { ...before, 'accounting-user-top': 1 });
  assert.deepEqual(scenario.state, state);
  const index = scenario.routes.find((row) => row.id === 'accounting');
  assert.equal(index.min, 1);
  assert.equal(index.max, 100);
});

test('0208 UserTop keeps the captured custom admin action and member index-only projection', () => {
  const { networkingDns } = require('./mock/scenarios/networking-dns.cjs');
  const definition = networkingDns('networking');
  assert.deepEqual(definition.session.actionsByRole.admin.network_interface_accounting, ['index', 'user_top']);
  assert.deepEqual(definition.session.actionsByRole.user.network_interface_accounting, ['index']);
  const admin = metadata({ role: 'admin', actions: definition.session.actionsByRole.admin }).response.resources.network_interface_accounting.actions;
  const member = metadata({ role: 'user', actions: definition.session.actionsByRole.user }).response.resources.network_interface_accounting.actions;
  assert.deepEqual(Object.keys(member), ['index']);
  assert.ok(admin.index);
  assert.equal(admin.user_top.method, 'GET');
  assert.equal(admin.user_top.path, '/v7.0/network_interface_accountings/user_top');
  assert.deepEqual(admin.user_top.aliases, []);
  assert.equal(admin.user_top.input.namespace, 'network_interface_accounting');
  assert.equal(admin.user_top.input.parameters.limit.type, 'Integer');
  assert.equal(admin.user_top.input.parameters.limit.default, 25);
  assert.equal(admin.user_top.input.parameters.from_bytes.type, 'Integer');
  assert.equal(admin.user_top.input.parameters.from_id, undefined);
  assert.equal(admin.user_top.output.namespace, 'network_interface_accountings');
  assert.equal(admin.user_top.output.layout, 'object_list');
  assert.deepEqual(Object.keys(admin.user_top.output.parameters).sort(), ['bytes', 'bytes_in', 'bytes_out', 'month', 'packets', 'packets_in', 'packets_out', 'user', 'year']);
  assert.equal(admin.user_top.output.parameters.user.type, 'Resource');
  for (const [name, parameter] of Object.entries(admin.user_top.output.parameters)) {
    if (name !== 'user') assert.equal(parameter.type, 'Integer');
  }
});

{
  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const { Scenario } = require('./mock-api.cjs');
  const factories = require('./mock/scenarios/index.cjs');
  const { metadata } = require('./mock/metadata.cjs');

  test('0207 borrowed revoke keeps its exact request and captured empty token output', async () => {
    const definition = await factories.auth();
    const scenario = new Scenario('0207-borrowed-revoke-regression', definition);
    const route = scenario.routes.find((candidate) => candidate.id === 'auth.borrowed-revoke');
    assert.equal(route.min, 1); assert.equal(route.max, 1);
    const output = metadata({ role: 'user', actions: {} }).response.authentication.token.resources.token.actions.revoke.output;
    assert.deepEqual(output, { layout: 'object', namespace: 'token', parameters: {} });
    const valid = { method: 'POST', url: '/_auth/token/tokens/revoke', rawBody: '{}', headers: { 'content-type': 'application/json', 'x-haveapi-auth-token': 'fixture-borrowed-2' } };
    for (const change of [
      { method: 'GET' }, { url: valid.url + '?extra=1' }, { rawBody: '' },
      { rawBody: JSON.stringify({ token: {} }) },
      { headers: { 'content-type': 'application/json' } },
      { headers: { ...valid.headers, 'x-haveapi-auth-token': 'unknown', authorization: 'Bearer fixture-access-1' } },
    ]) {
      const counts = structuredClone(scenario.result().counts);
      const state = structuredClone(definition.state);
      assert.equal((await scenario.dispatch({ ...valid, ...change })).status, 599);
      assert.deepEqual(scenario.result().counts, counts);
      assert.deepEqual(definition.state, state);
    }
    const accepted = await scenario.dispatch(valid);
    assert.equal(accepted.status, 200);
    assert.deepEqual(accepted.json.response, { token: {}, _meta: {} });
    assert.equal(route.count, 1);
    const state = structuredClone(definition.state);
    assert.equal((await scenario.dispatch(valid)).status, 599);
    assert.equal(route.count, 1);
    assert.deepEqual(definition.state, state);
  });
}


test('0220 config writes only changed and restored choices in the real API order', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const url = '/v7.0/system_configs/incident_policy_fixture_alpha/mode';
  const headers = { authorization: 'Bearer fixture-access-1' };
  const write = (value) => request('PUT', url, { system_config: { value } }, headers);
  for (const incoming of [
    write('observe'), write('enforce'),
    request('PUT', url, { system_config: { value: 'notify', extra: 1 } }, headers),
    request('PUT', url, { user: { value: 'notify' } }, headers),
    request('PUT', url, {}, headers),
    request('PUT', url, { system_config: { value: 'notify' } }),
    request('PUT', url, { system_config: { value: 'notify' } }, { authorization: 'Bearer fixture-access-2' }),
    request('PUT', url + '?unknown=1', { system_config: { value: 'notify' } }, headers),
    request('POST', url, { system_config: { value: 'notify' } }, headers),
    request('PUT', url + '-other', { system_config: { value: 'notify' } }, headers),
  ]) {
    const scenario = new Scenario('0220-config-negative', withSession(adminCluster()));
    const counts = scenario.result().counts;
    const state = structuredClone(scenario.state);
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    assert.deepEqual(scenario.result().counts, counts);
    assert.deepEqual(scenario.state, state);
  }
  const scenario = new Scenario('0220-config-positive', withSession(adminCluster()));
  const initial = scenario.result().counts;
  assert.equal(scenario.routes.some((route) => route.id === 'config.save.same'), false);
  assert.equal(scenario.state.mode, 'observe');
  const changed = scenario.routes.find((route) => route.id === 'config.save.changed');
  const restored = scenario.routes.find((route) => route.id === 'config.save.restored');
  assert.deepEqual(changed.after, []);
  assert.deepEqual(restored.after, ['config.save.changed']);
  for (const route of [changed, restored]) { assert.equal(route.min, 1); assert.equal(route.max, 1); }
  assert.equal((await scenario.dispatch(write('notify'))).status, 200);
  assert.equal(scenario.state.mode, 'notify');
  assert.equal((await scenario.dispatch(write('notify'))).status, 599);
  assert.equal(scenario.state.mode, 'notify');
  assert.equal((await scenario.dispatch(write('observe'))).status, 200);
  assert.equal(scenario.state.mode, 'observe');
  assert.equal((await scenario.dispatch(write('observe'))).status, 599);
  assert.deepEqual(scenario.result().counts, { ...initial, 'config.save.changed': 1, 'config.save.restored': 1 });
  assert.equal(scenario.routes.find((route) => route.id === 'cluster.help-view').max, 122);
});

test('0220 campaign landing has typed nested stats and one exact admin node overview', async () => {
  const { networkingDns } = require('./mock/scenarios/networking-dns.cjs');
  const definition = networkingDns('networking');
  const nodePath = '/v7.0/nodes/overview_list';
  const headers = { authorization: 'Bearer fixture-access-1' };
  const admin = metadata({ role: 'admin', actions: definition.session.actionsByRole.admin }).response.resources;
  assert.ok(admin.node.actions.overview_list);
  assert.deepEqual(definition.session.actionsByRole.user.node, ['index', 'show']);
  assert.equal(metadata({ role: 'user', actions: definition.session.actionsByRole.user }).response.resources.node.actions.overview_list, undefined);
  for (const incoming of [
    request('GET', nodePath),
    request('GET', nodePath, undefined, { authorization: 'Bearer fixture-access-2' }),
    request('GET', nodePath, undefined, { authorization: 'Bearer fixture-access-999' }),
    request('GET', nodePath, undefined, { 'x-haveapi-oauth2-token': 'fixture-access-1' }),
    request('POST', nodePath, undefined, headers),
    request('GET', nodePath + '/', undefined, headers),
    request('GET', nodePath + '?node[limit]=1', undefined, headers),
    request('GET', nodePath + '?_meta[count]=true', undefined, headers),
    request('GET', nodePath, {}, headers),
    request('GET', nodePath, null, headers),
  ]) {
    const scenario = new Scenario('0220-overview-negative', withSession(networkingDns('networking')));
    const before = scenario.result().counts;
    const state = structuredClone(scenario.state);
    assert.equal(before['cluster-node-overview'], 0);
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    assert.deepEqual(scenario.result().counts, before);
    assert.deepEqual(scenario.state, state);
  }
  const scenario = new Scenario('0220-landing-positive', withSession(definition));
  const state = structuredClone(scenario.state);
  const before = scenario.result().counts;
  const stats = await scenario.dispatch(request('GET', '/v7.0/cluster/full_stats', undefined, headers));
  assert.equal(stats.status, 200);
  assert.deepEqual(stats.json.response, { cluster: { nodes_online: 1, node_count: 1, vps_running: 8, vps_stopped: 0, vps_suspended: 0, vps_deleted: 0, vps_count: 8, user_active: 3, user_suspended: 0, user_deleted: 0, user_count: 3, ipv4_used: 4, ipv4_count: 256 }, _meta: {} });
  assert.equal(admin.cluster.actions.full_stats.output.namespace, 'cluster');
  for (const value of Object.values(stats.json.response.cluster)) assert.ok(Number.isSafeInteger(value));
  const overview = await scenario.dispatch(request('GET', nodePath, undefined, headers));
  assert.equal(overview.status, 200);
  const nodes = overview.json.response.nodes;
  assert.equal(nodes.length, 1);
  const node = nodes[0];
  assert.equal(node.id, 13);
  assert.equal(node.domain_name, 'fixture-node.example.test');
  assert.equal(node._meta.resolved, true);
  assert.deepEqual(node._meta.path_params, [13]);
  assert.equal(Object.keys(node).length, 17);
  assert.equal(node.vps_running, stats.json.response.cluster.vps_running);
  assert.ok(node.total_memory >= node.used_memory && node.used_memory >= 0);
  assert.equal(node.maintenance_lock, 'no');
  for (const [name, value] of Object.entries(node)) {
    if (name === '_meta') continue;
    const type = admin.node.actions.overview_list.output.parameters[name].type;
    if (type === 'Integer') assert.ok(Number.isSafeInteger(value));
    else if (type === 'Float') assert.equal(typeof value, 'number');
    else assert.equal(typeof value, 'string');
  }
  const accepted = { ...before, 'cluster-full-stats': 1, 'cluster-node-overview': 1 };
  assert.deepEqual(scenario.result().counts, accepted);
  assert.equal((await scenario.dispatch(request('GET', nodePath, undefined, headers))).status, 599);
  assert.deepEqual(scenario.result().counts, accepted);
  assert.deepEqual(scenario.state, state);
  const statsRoute = scenario.routes.find((route) => route.id === 'cluster-full-stats');
  assert.equal(statsRoute.min, 1); assert.equal(statsRoute.max, 4);
  const nodeRoute = scenario.routes.find((route) => route.id === 'cluster-node-overview');
  assert.equal(nodeRoute.min, 1); assert.equal(nodeRoute.max, 1);
});

test('0221 misc VPS read accepts only empty and complete legacy console queries', async () => {
  const { miscPages } = require('./mock/scenarios/misc-pages.cjs');
  const definition = miscPages();
  const scenario = new Scenario('0221-misc-vps-query', definition);
  const state = structuredClone(scenario.state);
  const route = scenario.routes.find((row) => row.id === 'misc.vps');
  assert.equal(route.method, 'GET');
  assert.equal(route.path, '/v7.0/vpses/101');
  assert.equal(route.min, 1);
  assert.equal(route.max, 30);
  const urls = ['/v7.0/vpses/101', '/v7.0/vpses/101?' + new URLSearchParams({
    '_meta[0]': 'includes', '_meta[1]': 'node__location',
  })];
  let response;
  for (const identity of [1, 2]) {
    for (const url of urls) {
      const accepted = await scenario.dispatch(request('GET', url, undefined,
        { authorization: `Bearer fixture-access-${identity}` }));
      assert.equal(accepted.status, 200);
      assert.equal(accepted.json.response.vps.id, 101);
      assert.equal(accepted.json.response.vps.user.id, 2);
      if (response) assert.deepEqual(accepted.json, response);
      response = structuredClone(accepted.json);
    }
  }
  assert.equal(scenario.result().counts['misc.vps'], 4);
  assert.equal(scenario.result().counts['reminder.vps'], 0);
  assert.equal(scenario.result().rejected, 0);
  assert.deepEqual(scenario.state, state);
});

test('0221 misc VPS query and transport negatives preserve fresh counts and state', async () => {
  const { miscPages } = require('./mock/scenarios/misc-pages.cjs');
  const consoleQuery = { '_meta[0]': 'includes', '_meta[1]': 'node__location' };
  const url = (query) => '/v7.0/vpses/101?' + new URLSearchParams(query);
  const invalidQueries = [
    { '_meta[0]': 'includes' }, { '_meta[1]': 'node__location' },
    { '_meta[0]': 'node__location', '_meta[1]': 'includes' },
    { '_meta[0]': 'includes', '_meta[1]': 'node' },
    { '_meta[includes]': 'node__location' },
    { ...consoleQuery, '_meta[2]': 'extra' }, { ...consoleQuery, extra: 'extra' },
    { extra: 'extra' }, { 'vps[limit]': '0' },
  ];
  const negatives = [
    ...invalidQueries.map((query) => ['GET', url(query)]),
    ['GET', url([['_meta[0]', 'includes'], ['_meta[0]', 'includes'], ['_meta[1]', 'node__location']])],
    ['GET', '/v7.0/vpses/101', {}], ['GET', url(consoleQuery), {}],
    ['POST', '/v7.0/vpses/101'], ['PUT', '/v7.0/vpses/101'],
    ['HEAD', '/v7.0/vpses/101'], ['GET', '/v7.0/vpses/102'], ['GET', '/v7.0/vpses/101/'],
  ];
  for (const [method, target, body] of negatives) {
    const scenario = new Scenario('0221-misc-vps-negative', miscPages());
    const state = structuredClone(scenario.state);
    const counts = scenario.result().counts;
    assert.equal((await scenario.dispatch(request(method, target, body,
      { authorization: 'Bearer fixture-access-1' }))).status, 599);
    assert.deepEqual(scenario.result().counts, counts);
    assert.equal(scenario.result().rejected, 1);
    assert.deepEqual(scenario.state, state);
  }
});

{
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const root=__dirname;
const {Scenario}=require(path.join(root,'mock-api.cjs'));
const factories=require(path.join(root,'mock/scenarios/index.cjs'));
async function fresh(name){const definition=await factories[name]();return{definition,scenario:new Scenario(name,definition)};}
function post(url,body){return{method:'POST',url,headers:{'content-type':'application/json'},rawBody:JSON.stringify(body)};}
async function rejected(scenario,definition,request){const counts=structuredClone(scenario.result().counts),state=structuredClone(definition.state);assert.equal((await scenario.dispatch(request)).status,599);assert.deepEqual(scenario.result().counts,counts);assert.deepEqual(definition.state,state);}
async function created(scenario,id,prefix,options={}){
 const vps={hostname:prefix+'-focused0222',os_template:31,cpu:1,memory:1024,swap:0,diskspace:options.diskspace??(options.admin?1024:10240),ipv4:0,ipv4_private:0,ipv6:0};
 if(options.admin)Object.assign(vps,{user:2,node:options.node||13,start:options.start??true,info:options.info||''});else Object.assign(vps,{location:12,user_namespace_map:111});
 const result=await scenario.dispatch(post('/v7.0/vpses',{vps}));assert.equal(result.status,200);assert.equal(scenario.requests.at(-1).id,'create-'+id);return result;
}
const scripts={admin:"#!/bin/sh\r\nprintf 'webui admin custom create\\n' > /root/webui-admin-create.txt\r\n",user:"#!/bin/sh\r\nprintf 'webui custom create\\n' > /root/webui-custom-create.txt\r\n",reinstall:"#!/bin/sh\r\nprintf 'webui reinstall custom\\n' > /root/webui-reinstall-custom.txt\r\n"};

test('0222 exact authored custom text accepts only CRLF without changing keys or state on rejection',async()=>{
 for(const [name,kind]of [['vps-admin-core','admin'],['vps-user-core','user'],['vps-user-core','reinstall']]){
  const{definition,scenario}=await fresh(name);let body,url,routeId;
  if(kind==='reinstall'){
   await created(scenario,403,'webui-reinstall');const clean=await scenario.dispatch(post('/v7.0/vpses/403/reinstall',{vps:{os_template:32}}));assert.equal(clean.status,200);assert.equal(scenario.requests.at(-1).id,'reinstall.clean');
   body={vps:{os_template:31,user_data_format:'script',user_data_content:scripts[kind]}};url='/v7.0/vpses/403/reinstall';routeId='reinstall.custom';
  }else{
   const vps={hostname:(kind==='admin'?'webui-admin-custom':'webui-custom')+'-focused0222',os_template:31,cpu:1,memory:1024,swap:0,diskspace:kind==='admin'?1024:10240,ipv4:0,ipv4_private:0,ipv6:0,user_data_format:'script',user_data_content:scripts[kind]};
   if(kind==='admin')Object.assign(vps,{user:2,node:13,start:false,info:'Webui admin create custom user data'});else Object.assign(vps,{location:12,user_namespace_map:111});body={vps};url='/v7.0/vpses';routeId='create-402';
  }
  for(const content of [scripts[kind].replaceAll('\r\n','\n'),scripts[kind].replace('\r\n','\n'),scripts[kind].slice(0,-2),scripts[kind].replace('printf','echo'),scripts[kind].replace('\\n','n')])await rejected(scenario,definition,post(url,{vps:{...body.vps,user_data_content:content}}));
  const result=await scenario.dispatch(post(url,body));assert.equal(result.status,200);assert.equal(scenario.requests.at(-1).id,routeId);assert.equal(scenario.result().counts[routeId],1);
 }
});

test('0222 swap keeps exact member false fields and typed empty responses with unchanged effects',async()=>{
 for(const admin of [false,true]){
  const{definition,scenario}=await fresh(admin?'vps-admin-ops':'vps-user-ops');let source,target,body;
  if(admin){await created(scenario,405,'webui-admin-swap-a',{admin:true,start:true});await created(scenario,406,'webui-admin-swap-b',{admin:true,node:23,start:true});source=405;target=406;body={vps:{vps:target,resources:true,hostname:true,expirations:true}};}
  else{await created(scenario,401,'webui-clone-src',{diskspace:1024});const clone=await scenario.dispatch(post('/v7.0/vpses/401/clone',{vps:{hostname:'webui-clone-copy-focused0222',dataset_plans:false,features:false,resources:false,stop:false,location:22}}));assert.equal(clone.status,200);source=401;target=402;body={vps:{vps:target,hostname:false,resources:false}};}
  if(!admin){
   for(const field of ['hostname','resources'])for(const value of [true,'false',0,null])await rejected(scenario,definition,post('/v7.0/vpses/'+source+'/swap_with',{vps:{...body.vps,[field]:value}}));
   for(const field of ['hostname','resources']){const vps={...body.vps};delete vps[field];await rejected(scenario,definition,post('/v7.0/vpses/'+source+'/swap_with',{vps}));}
   await rejected(scenario,definition,post('/v7.0/vpses/'+source+'/swap_with',{vps:{...body.vps,expirations:false}}));
  }
  const reply=await scenario.dispatch(post('/v7.0/vpses/'+source+'/swap_with',body));assert.equal(reply.status,200);assert.deepEqual(reply.json.response.vps,{});assert.equal(scenario.result().counts.swap,1);assert.equal(definition.state.rows[source].node_id,23);assert.equal(definition.state.rows[target].node_id,13);
 }
});

test('0222 password hash namespace preserves lifecycle feedback and console receipt contracts',async()=>{
 for(const consoleCase of [false,true]){
  const{definition,scenario}=await fresh(consoleCase?'vps-user-ops':'vps-lifecycle');const id=consoleCase?405:401;await created(scenario,id,consoleCase?'webui-console-ops':'webui-vps');
  const request=post('/v7.0/vpses/'+id+'/passwd',{vps:{type:'simple'}});
  await rejected(scenario,definition,post('/v7.0/vpses/'+id+'/passwd',{vps:{type:'secure'}}));
  const reply=await scenario.dispatch(request);assert.equal(reply.status,200);assert.deepEqual(Object.keys(reply.json.response.vps),['password']);assert.match(reply.json.response.vps.password,/^[a-zA-Z2-9]{8}$/);assert.equal(scenario.result().counts[consoleCase?'console.password':'password'],1);
  if(consoleCase){
   assert.equal(reply.json.response._meta.action_state_id,5001);
   const show=await scenario.dispatch({method:'GET',url:'/v7.0/action_states/5001',headers:{},rawBody:''});assert.equal(show.status,200);assert.equal(show.json.response.action_state.finished,false);
   const poll=await scenario.dispatch({method:'GET',url:'/v7.0/action_states/5001/poll?'+new URLSearchParams({'action_state[timeout]':'15','action_state[update_in]':'3','action_state[current]':'0','action_state[total]':'1','action_state[status]':'true'}),headers:{},rawBody:''});assert.equal(poll.status,200);assert.equal(poll.json.response.action_state.finished,true);assert.equal(scenario.result().counts['receipt.5001.show'],1);assert.equal(scenario.result().counts['receipt.5001.poll'],1);
  }
 }
});

test('0222 migration target stays private and exact before and after the single stopped transition',async()=>{
 const{definition,scenario}=await fresh('vps-admin-ops');
 const read=(url,headers={authorization:'Bearer fixture-access-1'},rawBody='')=>({method:'GET',url,headers,rawBody});
 const url=(p,q)=>p+'?'+new URLSearchParams(q);
 const nodeURL=url('/v7.0/nodes/25',{'_meta[includes]':'location__environment'});
 const tuples=['public_access','private_access'].map(role=>url('/v7.0/ip_addresses',{'_meta[includes]':'user','ip_address[version]':'4','ip_address[assigned_to_interface]':'false','ip_address[location]':'24','ip_address[network_enabled]':'true','ip_address[limit]':'1','ip_address[role]':role}));
 const resourceURL=url('/v7.0/users/2/cluster_resources',{'cluster_resource[environment]':'21','_meta[includes]':'environment,cluster_resource'});
 const originalNode=await scenario.dispatch(read('/v7.0/nodes/23'));
 assert.equal(originalNode.status,200);assert.equal(originalNode.json.response.node.location.id,22);assert.equal(originalNode.json.response.node.location.environment.id,11);
 for(const identity of [1,2,3]){
  const reply=await scenario.dispatch(read('/v7.0/nodes?'+new URLSearchParams({'node[type]':'node'}),{authorization:'Bearer fixture-access-'+identity}));assert.equal(reply.status,200);
  assert.equal(reply.json.response.nodes.filter(n=>n.id===25).length,identity===1?1:0);assert.equal(reply.json.response._meta.total_count,identity===1?3:2);
  assert.deepEqual(reply.json.response.nodes.find(n=>n.id===23),originalNode.json.response.node);
 }
 assert.deepEqual(definition.fixtures.cluster.nodes.migration,{id:25,name:'fixture-migration-node',domainName:'fixture-migration-node.example.test',locationId:24,environmentId:21});assert.equal(definition.fixtures.cluster.nodes.node2.id,23);
 await rejected(scenario,definition,read(nodeURL));await created(scenario,402,'webui-admin-migrate',{admin:true,start:false});
 for(const u of [...tuples,resourceURL])await rejected(scenario,definition,read(u));
 for(const h of [{},{authorization:'Bearer fixture-access-2'},{authorization:'Bearer unknown','x-haveapi-oauth2-token':'fixture-access-1'},{authorization:'Bearer fixture-access-3'}])await rejected(scenario,definition,read(nodeURL,h));
 for(const u of [nodeURL+'&extra=1',nodeURL.replace('location__environment','location')])await rejected(scenario,definition,read(u));
 await rejected(scenario,definition,read(nodeURL,{authorization:'Bearer fixture-access-1','content-type':'application/json'},'null'));
 for(let i=0;i<2;i++){const reply=await scenario.dispatch(read(nodeURL));assert.equal(reply.status,200);const n=reply.json.response.node;assert.equal(n.id,25);assert.deepEqual(n._meta.path_params,[25]);assert.equal(n.location.id,24);assert.deepEqual(n.location._meta.path_params,[24]);assert.equal(n.location.environment.id,21);assert.deepEqual(n.location.environment._meta.path_params,[21]);assert.deepEqual(reply.json.response._meta.path_params,[25]);}
 const body={vps:{node:25,cleanup_data:false,maintenance_window:false,no_start:true,reason:'Webui admin migrate coverage',replace_ip_addresses:true,send_mail:false,skip_start:true,transfer_ip_addresses:true,rsync:false,mounts_to_exports:false}};
 const mutation=()=>({...post('/v7.0/vpses/402/migrate',body),headers:{'content-type':'application/json',authorization:'Bearer fixture-access-1'}});
 for(const key of ['rsync','mounts_to_exports']){
  for(const value of [true,'false',null,0])await rejected(scenario,definition,{...mutation(),rawBody:JSON.stringify({vps:{...body.vps,[key]:value}})});
  const vps={...body.vps};delete vps[key];await rejected(scenario,definition,{...mutation(),rawBody:JSON.stringify({vps})});
 }
 for(const extra of [{headers:{'content-type':'application/json',authorization:'Bearer fixture-access-2'}},{rawBody:JSON.stringify({vps:{...body.vps,node:23}})},{rawBody:JSON.stringify({vps:{...body.vps,extra:false}})}])await rejected(scenario,definition,{...mutation(),...extra});
 const reply=await scenario.dispatch(mutation());assert.equal(reply.status,200);assert.deepEqual(reply.json.response.vps,{});assert.equal(definition.state.rows[402].node_id,25);assert.equal(definition.state.rows[402].is_running,false);assert.equal(definition.state.rows[402].node.location.environment.id,21);assert.deepEqual(definition.state.mutations,['create-402','migrate']);
 await rejected(scenario,definition,read(nodeURL));
 for(const u of [...tuples,resourceURL]){
  await rejected(scenario,definition,read(u,{authorization:'Bearer fixture-access-2'}));
  await rejected(scenario,definition,read(u+'&extra=1'));
  await rejected(scenario,definition,read(u,{authorization:'Bearer fixture-access-1','content-type':'application/json'},'null'));
 }
 for(let i=0;i<3;i++){
  for(const u of tuples){const r=await scenario.dispatch(read(u));assert.equal(r.status,200);assert.deepEqual(r.json.response.ip_addresses,[]);}
  const r=await scenario.dispatch(read(resourceURL));assert.equal(r.status,200);const rows=r.json.response.cluster_resources;assert.equal(rows.length,7);assert.equal(r.json.response._meta.total_count,7);
  for(const row of rows){assert.equal(row.environment.id,21);assert.equal(row.cluster_resource.id,row.id-100);assert.deepEqual(row._meta.path_params,[2,row.id]);assert.equal(row.value,999999);assert.equal(row.used,0);assert.equal(row.free,999999);}
 }
 for(const id of ['migration.ip-public_access','migration.ip-private_access','migration.resources']){const r=scenario.routes.find(r=>r.id===id);assert.equal(r.min,3);assert.equal(r.max,3);assert.equal(r.count,3);}
 const currentNode=await scenario.dispatch(read('/v7.0/nodes/23'));assert.deepEqual(currentNode.json,originalNode.json);
 for(const u of [...tuples,resourceURL])await rejected(scenario,definition,read(u));
});

test('0222 three reinstall empty object responses preserve existing template transitions and order',async()=>{
 const{definition,scenario}=await fresh('vps-user-core');await created(scenario,403,'webui-reinstall');
 const custom={vps:{os_template:31,user_data_format:'script',user_data_content:scripts.reinstall}};
 await rejected(scenario,definition,post('/v7.0/vpses/403/reinstall',custom));
 const clean=await scenario.dispatch(post('/v7.0/vpses/403/reinstall',{vps:{os_template:32}}));assert.equal(clean.status,200);assert.deepEqual(clean.json.response.vps,{});assert.equal(definition.state.rows[403].os_template_id,32);
 const result=await scenario.dispatch(post('/v7.0/vpses/403/reinstall',custom));assert.equal(result.status,200);assert.deepEqual(result.json.response.vps,{});assert.equal(definition.state.rows[403].os_template_id,31);assert.deepEqual(definition.state.mutations,['create-403','reinstall.clean','reinstall.custom']);
 const life=await fresh('vps-lifecycle');await created(life.scenario,401,'webui-vps');const r=await life.scenario.dispatch(post('/v7.0/vpses/401/reinstall',{vps:{os_template:32,vps_user_data:202}}));assert.equal(r.status,200);assert.deepEqual(r.json.response.vps,{});assert.equal(life.definition.state.rows[401].os_template_id,32);assert.deepEqual(life.definition.state.mutations,['create-401','reinstall']);
 for(const [s,id]of [[scenario,'reinstall.clean'],[scenario,'reinstall.custom'],[life.scenario,'reinstall']]){const r=s.routes.find(r=>r.id===id);assert.equal(r.min,1);assert.equal(r.max,1);assert.equal(r.count,1);}
});

test('0222 user-core member associations retain exact captured show descriptors without new HTTP routes',async()=>{
 const{vpsFrame}=require(path.join(root,'mock/scenarios/vps-lifecycle.cjs'));
 const{metadata,readCapture}=require(path.join(root,'mock/metadata.cjs'));
 const{sharedActions,mergeActions}=require(path.join(root,'mock/session.cjs'));
 const original=vpsFrame([401,402,403]);Object.assign(original.actions,{ip_address:['index','assign','free'],host_ip_address:['index','assign','free']});original.actions.network_interface.push('show');
 const old=original.definition().session.actionsByRole,{definition,scenario}=await fresh('vps-user-core'),current=definition.session.actionsByRole;
 assert.deepEqual(current.admin,old.admin);assert.deepEqual(current.user,{...old.user,ip_address:[...old.user.ip_address,'show'],network:['show'],user:[...old.user.user,'update'],language:['show','index']});
 const captured=readCapture('user.en.json').response,projected=metadata({role:'user',actions:mergeActions(sharedActions,current.user)}).response;
 for(const resource of ['ip_address','network'])assert.deepEqual(projected.resources[resource].actions.show,captured.resources[resource].actions.show);
 assert.equal(projected.resources.host_ip_address.actions.show,undefined);
 for(const name of ['vps-lifecycle','vps-admin-core','vps-admin-ops','vps-user-ops']){const other=(await fresh(name)).definition.session.actionsByRole;for(const role of ['user','admin']){assert.deepEqual(other[role].ip_address,['index']);assert.equal(other[role].network,undefined);}}
 assert.equal(scenario.routes.some(r=>r.path==='/v7.0/ip_addresses/901'),false);assert.equal(scenario.routes.some(r=>r.path==='/v7.0/networks/801'),false);
});

}


test('0238 created location keeps its own identity through list show and edit', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const definition = adminCluster();
  const c = definition.fixtures.clusterAdmin.locations.create;
  const headers = { authorization: 'Bearer fixture-access-1' };
  const create = { location: { label: c.label, description: c.description, environment: 11, has_ipv6: false, remote_console_server: c.remoteConsoleServer, domain: c.domain } };
  const edit = { location: { label: c.editedLabel, description: c.editedDescription, has_ipv6: false, remote_console_server: c.remoteConsoleServer, domain: c.editedDomain } };
  for (const incoming of [
    request('PUT', '/v7.0/locations/33', edit, headers),
    request('PUT', '/v7.0/locations/12', edit, headers),
    request('POST', '/v7.0/locations', { location: { ...create.location, extra: true } }, headers),
  ]) {
    const negative = new Scenario('0238-location-negative', withSession(adminCluster()));
    const counts = negative.result().counts;
    const state = structuredClone(negative.state);
    assert.equal((await negative.dispatch(incoming)).status, 599);
    assert.deepEqual(negative.result().counts, counts);
    assert.deepEqual(negative.state, state);
  }
  const scenario = new Scenario('0238-location', withSession(definition));
  const seeds = structuredClone(scenario.state.locations);
  assert.deepEqual(seeds.map((row) => row.id), [12, 22]);
  const created = await scenario.dispatch(request('POST', '/v7.0/locations', create, headers));
  assert.equal(created.status, 200);
  const own = created.json.response.location;
  assert.equal(own.id, 33);
  assert.deepEqual(own._meta.path_params, [33]);
  assert.deepEqual(created.json.response._meta.path_params, [33]);
  assert.equal(scenario.state.locations[2].id, 33);
  const list = await scenario.dispatch(request('GET', '/v7.0/locations', undefined, headers));
  assert.deepEqual(list.json.response.locations.map((row) => row.id), [12, 22, 33]);
  const show = await scenario.dispatch(request('GET', '/v7.0/locations/33', undefined, headers));
  assert.equal(show.status, 200);
  assert.equal(show.json.response.location.id, 33);
  assert.deepEqual(show.json.response._meta.path_params, [33]);
  const before = scenario.result().counts;
  const state = structuredClone(scenario.state);
  assert.equal((await scenario.dispatch(request('PUT', '/v7.0/locations/12', edit, headers))).status, 599);
  assert.deepEqual(scenario.result().counts, before);
  assert.deepEqual(scenario.state, state);
  const updated = await scenario.dispatch(request('PUT', '/v7.0/locations/33', edit, headers));
  assert.equal(updated.status, 200);
  assert.equal(updated.json.response.location.id, 33);
  assert.equal(updated.json.response.location.label, c.editedLabel);
  assert.deepEqual(updated.json.response.location._meta.path_params, [33]);
  assert.deepEqual(updated.json.response._meta.path_params, [33]);
  assert.deepEqual(scenario.state.locations.slice(0, 2), seeds);
  for (const id of ['location.create', 'location.edit']) {
    const route = scenario.routes.find((row) => row.id === id);
    assert.equal(route.min, 1); assert.equal(route.max, 1); assert.equal(route.count, 1);
  }
  assert.deepEqual(scenario.routes.find((row) => row.id === 'location.edit').after, ['location.create']);
  const help = scenario.routes.find((row) => row.id === 'cluster.help-view');
  assert.equal(help.max, 122);
  assert.equal(help.query({ 'help_box[view]': 'true', 'help_box[limit]': '1000', 'help_box[page]': 'cluster', 'help_box[action]': 'location_edit_save' }), false);
});

test('0238 campaign pagination tuples require complete admin reads and preserve legacy shapes', async () => {
  const { networkingDns } = require('./mock/scenarios/networking-dns.cjs');
  const headers = { authorization: 'Bearer fixture-access-1' };
  const cases = [
    { id: 'networks', path: '/v7.0/networks', namespace: 'network', output: 'networks', rows: 3, query: { 'network[limit]': '500', 'network[from_id]': '0' }, legacy: { 'network[limit]': '100', 'network[from_id]': '0', 'network[usable_for]': 'vps' }, legacyRows: 2 },
    { id: 'locations', path: '/v7.0/locations', namespace: 'location', output: 'locations', rows: 1, query: { 'location[limit]': '500', 'location[from_id]': '0' }, legacy: { 'location[limit]': '100', 'location[from_id]': '0', 'location[has_hypervisor]': 'true' }, legacyRows: 1 },
    { id: 'candidates', path: '/v7.0/ip_release_campaigns/candidates', namespace: 'ip_release_campaign', output: 'ip_release_campaigns', rows: 5, query: { 'ip_release_campaign[access]': 'public_access', 'ip_release_campaign[versions]': '4', 'ip_release_campaign[networks]': '', 'ip_release_campaign[locations]': '', 'ip_release_campaign[limit]': '500', 'ip_release_campaign[from_id]': '0' }, legacy: { 'ip_release_campaign[access]': 'public_access', 'ip_release_campaign[versions]': '4', 'ip_release_campaign[networks]': '', 'ip_release_campaign[locations]': '', 'ip_release_campaign[limit]': '100', 'ip_release_campaign[from_id]': '0', '_meta[includes]': 'user,network__primary_location' }, legacyRows: 5 },
  ];
  for (const c of cases) {
    const url = (query) => c.path + '?' + new URLSearchParams(query);
    const negatives = [
      request('GET', url(c.query)),
      request('GET', url(c.query), undefined, { authorization: 'Bearer fixture-access-2' }),
      request('GET', url(c.query), undefined, { authorization: 'Bearer fixture-access-999' }),
      request('GET', url(c.query), undefined, { 'x-haveapi-oauth2-token': 'fixture-access-1' }),
      request('POST', url(c.query), undefined, headers),
      request('GET', c.path + '-other?' + new URLSearchParams(c.query), undefined, headers),
      request('GET', url(c.query), {}, headers),
      request('GET', url(c.query), null, headers),
      request('GET', url({ ...c.query, [`${c.namespace}[from_id]`]: '1' }), undefined, headers),
      request('GET', url({ ...c.query, [`${c.namespace}[limit]`]: '501' }), undefined, headers),
      request('GET', url({ ...c.query, '_meta[count]': 'true' }), undefined, headers),
      request('GET', url({ ...c.query, [`${c.namespace}[user]`]: '1' }), undefined, headers),
      request('GET', url({ ...c.query, [`${c.namespace}[usable_for]`]: 'vps' }), undefined, headers),
      request('GET', url(c.query) + `&${encodeURIComponent(c.namespace + '[limit]')}=500`, undefined, headers),
    ];
    for (const key of Object.keys(c.query)) {
      if (key === `${c.namespace}[limit]`) continue; // This subset was already accepted by legacy.
      const missing = { ...c.query }; delete missing[key];
      negatives.push(request('GET', url(missing), undefined, headers));
      negatives.push(request('GET', url({ ...c.query, [key]: 'unsupported' }), undefined, headers));
    }
    for (const incoming of negatives) {
      const scenario = new Scenario('0238-query-negative', withSession(networkingDns('networking')));
      const counts = scenario.result().counts;
      const state = structuredClone(scenario.state);
      assert.equal(counts[c.id], 0);
      assert.equal((await scenario.dispatch(incoming)).status, 599);
      assert.deepEqual(scenario.result().counts, counts);
      assert.deepEqual(scenario.state, state);
    }
    const scenario = new Scenario('0238-query-positive', withSession(networkingDns('networking')));
    const state = structuredClone(scenario.state);
    const counts = scenario.result().counts;
    const positive = await scenario.dispatch(request('GET', url(c.query), undefined, headers));
    assert.equal(positive.status, 200);
    assert.equal(positive.json.response[c.output].length, c.rows);
    const legacy = await scenario.dispatch(request('GET', url(c.legacy), undefined, { authorization: 'Bearer fixture-access-2' }));
    assert.equal(legacy.status, 200);
    assert.equal(legacy.json.response[c.output].length, c.legacyRows);
    const subset = { ...c.query }; delete subset[`${c.namespace}[limit]`];
    assert.equal((await scenario.dispatch(request('GET', url(subset), undefined, headers))).status, 200);
    assert.deepEqual(scenario.state, state);
    assert.deepEqual(scenario.result().counts, { ...counts, [c.id]: 3 });
    const route = scenario.routes.find((row) => row.id === c.id);
    assert.equal(route.min, 1); assert.equal(route.max, 100);
  }
});

test('0240 misc detail admits three exact VPS queries and finite typed admin reads', async () => {
  const { miscPages } = require('./mock/scenarios/misc-pages.cjs');
  const definition = miscPages();
  const scenario = new Scenario('0240-misc-detail', definition);
  const initial = structuredClone(scenario.state);
  const headers = { authorization: 'Bearer fixture-access-1' };
  const detail = { '_meta[includes]': 'node__location__environment,user,os_template,user_namespace_map' };
  const url = (path, query) => path + (Object.keys(query).length ? '?' + new URLSearchParams(query) : '');
  for (const query of [{}, { '_meta[0]': 'includes', '_meta[1]': 'node__location' }, detail]) {
    assert.equal((await scenario.dispatch(request('GET', url('/v7.0/vpses/101', query), undefined, headers))).status, 200);
  }
  const routes = scenario.routes.filter((route) => route.id.startsWith('info.'));
  assert.equal(routes.length, 13);
  let host;
  for (const [index, route] of routes.entries()) {
    assert.equal(route.min, 1); assert.equal(route.max, 1);
    assert.deepEqual(route.after, [index ? routes[index - 1].id : 'misc.vps']);
    const response = await scenario.dispatch(request('GET', url(route.path, route.query), undefined, headers));
    assert.equal(response.status, 200);
    const namespace = Object.keys(response.json.response).find((key) => key !== '_meta');
    const rows = response.json.response[namespace];
    assert.ok(Array.isArray(rows));
    assert.equal(response.json.response._meta.total_count, rows.length);
    if (route.id === 'info.hosts') {
      assert.equal(rows.length, 1); [host] = rows;
      assert.equal(host.id, 53); assert.equal(host.vps.id, 101);
      assert.equal(host.ip_address.id, 52); assert.equal(host.ip_address.network.id, 51);
      assert.equal(host.addr, host.ip_addr); assert.equal(host.addr, host.ip_address.addr);
      assert.equal(host.ip_address.network.ip_version, 4);
      assert.equal(host.ip_address.network.role, 'public_access');
      for (const row of [host, host.vps, host.ip_address, host.ip_address.network]) {
        assert.equal(row._meta.resolved, true); assert.deepEqual(row._meta.path_params, [row.id]);
      }
    } else if (route.id === 'info.resources') {
      assert.equal(rows.length, 4);
      for (const [i, row] of rows.entries()) {
        assert.equal(row.id, 31 + i); assert.deepEqual(row._meta.path_params, [2, 31 + i]);
        assert.equal(row._meta.resolved, true); assert.equal(row.environment.id, 11);
        assert.equal(row.environment._meta.resolved, true);
        assert.equal(row.cluster_resource.id, row.id);
        assert.equal(row.cluster_resource.name, ['cpu', 'memory', 'swap', 'diskspace'][i]);
        assert.equal(row.cluster_resource.label, row.cluster_resource.name);
        assert.deepEqual(row.cluster_resource._meta.path_params, [row.id]);
        assert.equal(row.cluster_resource._meta.resolved, true);
        assert.deepEqual([row.cluster_resource.min, row.cluster_resource.max, row.cluster_resource.stepsize], [0, 8192, 1]);
        assert.deepEqual([row.value, row.used, row.free], [8192, 0, 8192]);
      }
    } else if (route.id === 'info.maintenance') {
      assert.deepEqual(response.json.response._meta.path_params, [101]);
      assert.equal(rows.length, 7);
      for (const [weekday, row] of rows.entries()) {
        assert.deepEqual(Object.keys(row).sort(), ['_meta', 'closes_at', 'is_open', 'opens_at', 'weekday']);
        assert.equal(row.weekday, weekday); assert.equal(row.is_open, true);
        assert.equal(typeof row.is_open, 'boolean');
        for (const name of ['weekday', 'opens_at', 'closes_at']) assert.ok(Number.isInteger(row[name]));
        assert.equal(row.opens_at, 0); assert.equal(row.closes_at, 1440);
        assert.deepEqual(row._meta, { resolved: true, path_params: [101, 1011 + weekday] });
      }
    } else if (route.id === 'info.namespace') {
      assert.equal(rows.length, 1); const [map] = rows;
      assert.equal(map.id, 43); assert.equal(typeof map.label, 'string');
      assert.deepEqual(map._meta.path_params, [43]); assert.equal(map._meta.resolved, true);
      assert.equal(map.user_namespace.id, 44); assert.equal(typeof map.user_namespace.name, 'string');
      assert.deepEqual(map.user_namespace._meta.path_params, [44]); assert.equal(map.user_namespace._meta.resolved, true);
      assert.equal(Object.hasOwn(map, 'user'), false);
    } else {
      assert.deepEqual(rows, []);
      if (route.id === 'info.namespace-entries') assert.deepEqual(response.json.response._meta.path_params, [43]);
    }
  }
  assert.deepEqual(scenario.state, initial);
  assert.equal(scenario.result().rejected, 0);
  for (const route of routes) assert.equal(scenario.result().counts[route.id], 1);
  const accounting = routes.find((route) => route.id === 'info.accounting');
  assert.equal(accounting.query['network_interface_accounting[year]'], String(new Date().getFullYear()));
  assert.equal(accounting.query['network_interface_accounting[month]'], String(new Date().getMonth() + 1));
});

test('0240 misc new reads reject transport identity query order and exhaustion without state changes', async () => {
  const { miscPages } = require('./mock/scenarios/misc-pages.cjs');
  const headers = { authorization: 'Bearer fixture-access-1' };
  const detail = '/v7.0/vpses/101?' + new URLSearchParams({ '_meta[includes]': 'node__location__environment,user,os_template,user_namespace_map' });
  const routes = miscPages().routes.filter((route) => route.id.startsWith('info.'));
  const url = (path, query) => path + (Object.keys(query).length ? '?' + new URLSearchParams(query) : '');
  async function ready(index) {
    const scenario = new Scenario('0240-fresh-negative', miscPages());
    assert.equal((await scenario.dispatch(request('GET', detail, undefined, headers))).status, 200);
    for (const route of routes.slice(0, index)) {
      assert.equal((await scenario.dispatch(request('GET', url(route.path, route.query), undefined, headers))).status, 200);
    }
    return scenario;
  }
  async function rejects(scenario, incoming) {
    const counts = scenario.result().counts, state = structuredClone(scenario.state);
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    assert.deepEqual(scenario.result().counts, counts); assert.deepEqual(scenario.state, state);
  }
  for (const [index, route] of routes.entries()) {
    const target = url(route.path, route.query);
    const invalid = [request('GET', target),
      request('GET', target, undefined, { authorization: 'Bearer fixture-access-2' }),
      request('GET', target, undefined, { authorization: 'Bearer fixture-access-999' }),
      request('GET', target, undefined, { 'x-haveapi-oauth2-token': 'fixture-access-1' }),
      request('POST', target, undefined, headers), request('GET', route.path + '/other', undefined, headers),
      request('GET', target, {}, headers), request('GET', target, null, headers),
      request('GET', url(route.path, { ...route.query, extra: 'extra' }), undefined, headers)];
    for (const key of Object.keys(route.query)) {
      const missing = { ...route.query }; delete missing[key];
      // The old NAS predicate already accepts its dataset-only subset.
      if (!(route.id === 'info.datasets' && key === 'dataset[role]')) {
        invalid.push(request('GET', url(route.path, missing), undefined, headers));
      }
      invalid.push(request('GET', url(route.path, { ...route.query, [key]: 'wrong' }), undefined, headers));
      const duplicate = new URLSearchParams(route.query); duplicate.append(key, route.query[key]);
      invalid.push(request('GET', route.path + '?' + duplicate, undefined, headers));
    }
    for (const incoming of invalid) await rejects(await ready(index), incoming);
    await rejects(new Scenario('0240-out-of-order', miscPages()), request('GET', target, undefined, headers));
    const exhausted = await ready(index);
    assert.equal((await exhausted.dispatch(request('GET', target, undefined, headers))).status, 200);
    await rejects(exhausted, request('GET', target, undefined, headers));
  }
  for (const query of [
    { '_meta[includes]': 'node__location__environment,user,os_template' },
    { '_meta[includes]': 'node__location__environment,user,os_template,user_namespace_map', extra: 'extra' },
  ]) await rejects(new Scenario('0240-detail-query-negative', miscPages()), request('GET', url('/v7.0/vpses/101', query), undefined, headers));
});

test('0240 misc admin projection and existing PTR NAS template userdata contracts remain distinct', async () => {
  const { miscPages } = require('./mock/scenarios/misc-pages.cjs');
  const before = require('./mock/scenarios/support-pages.cjs').supportSeed();
  const definition = miscPages(), scenario = new Scenario('0240-existing-contracts', definition);
  const admin = metadata({ role: 'admin', actions: definition.session.actionsByRole.admin }).response.resources;
  const user = metadata({ role: 'user', actions: definition.session.actionsByRole.user }).response.resources;
  assert.ok(admin.vps.actions.reinstall);
  assert.equal(user.vps.actions.reinstall, undefined);
  for (const name of ['ssh_host_key', 'mount', 'feature']) {
    assert.ok(admin.vps.resources[name].actions.index);
    assert.equal(user.vps.resources[name], undefined);
  }
  assert.ok(admin.vps.resources.maintenance_window.actions.index);
  assert.equal(user.vps.resources.maintenance_window, undefined);
  assert.ok(admin.user_namespace_map.actions.index);
  assert.ok(admin.user_namespace_map.actions.show);
  assert.ok(admin.user_namespace_map.resources.entry.actions.index);
  assert.ok(admin.user_namespace.actions.show);
  assert.equal(user.user_namespace_map.actions.index, undefined);
  assert.ok(user.user_namespace_map.actions.show);
  assert.equal(user.user_namespace_map.resources.entry, undefined);
  assert.ok(admin.user.resources.public_key.actions.index);
  assert.ok(admin.user.resources.cluster_resource.actions.index);
  assert.ok(admin.cluster_resource.actions.show);
  for (const name of ['network_interface', 'network_interface_accounting', 'dns_resolver']) {
    assert.ok(admin[name].actions.index); assert.equal(user[name], undefined);
  }
  assert.deepEqual(definition.session.actionsByRole.user.cluster, before.actions.cluster);
  const headers = { authorization: 'Bearer fixture-access-1' };
  for (const [path, query, namespace, size] of [
    ['/v7.0/host_ip_addresses', { 'host_ip_address[ip_address]': '52', 'host_ip_address[limit]': '25', '_meta[includes]': 'user,vps' }, 'host_ip_addresses', 1],
    ['/v7.0/datasets', { 'dataset[role]': 'primary', 'dataset[user]': '2', 'dataset[limit]': '10', 'dataset[from_id]': '0' }, 'datasets', 1],
    ['/v7.0/os_templates', {}, 'os_templates', 1],
    ['/v7.0/os_templates', {}, 'os_templates', 1],
    ['/v7.0/vps_user_data', { 'vps_user_data[user]': '2' }, 'vps_user_data', 0],
  ]) {
    const url = path + (Object.keys(query).length ? '?' + new URLSearchParams(query) : '');
    const result = await scenario.dispatch(request('GET', url, undefined, headers));
    assert.equal(result.status, 200); assert.equal(result.json.response[namespace].length, size);
  }
  for (const route of scenario.routes.filter((route) => route.id.startsWith('info.'))) assert.equal(scenario.result().counts[route.id], 0);
  assert.deepEqual(definition.state, { data: [], deployed: false });
});

test('0250 package items and campaign addresses retain legacy queries and admit only complete admin alternatives', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const { networkingDns } = require('./mock/scenarios/networking-dns.cjs');
  const headers = { authorization: 'Bearer fixture-access-1' };
  const cases = [
    { factory: adminCluster, id: 'package.items', path: '/v7.0/cluster_resource_packages/72/items', output: 'items', size: 0,
      query: { '_meta[includes]': 'cluster_resource' }, legacy: [{}], invalid: [
        { '_meta[includes]': 'other' }, { 'item[includes]': 'cluster_resource' },
        { '_meta[includes]': 'cluster_resource', 'item[limit]': '25' }, { 'item[from_id]': '0' },
      ] },
    { factory: () => networkingDns('networking'), id: 'campaign-addresses', path: '/v7.0/ip_release_campaigns/1501/addresses', output: 'addresses', size: 4,
      query: { 'address[limit]': '500', 'address[from_id]': '0' },
      legacy: [{}, { 'address[limit]': '25' }, { 'address[limit]': '100' }, { 'address[from_id]': '0' },
        { 'address[limit]': '25', 'address[from_id]': '0' }, { 'address[limit]': '100', 'address[from_id]': '0' }], invalid: [
        { 'address[limit]': '500' }, { 'address[limit]': '500', 'address[from_id]': '1' },
        { 'address[limit]': '501', 'address[from_id]': '0' }, { 'ip_release_campaign[limit]': '500', 'ip_release_campaign[from_id]': '0' },
        { 'address[limit]': '500', 'address[from_id]': '0', '_meta[count]': 'true' },
      ] },
  ];
  for (const c of cases) {
    const url = (query) => c.path + '?' + new URLSearchParams(query);
    const invalid = [request('GET', url(c.query)),
      request('GET', url(c.query), undefined, { authorization: 'Bearer fixture-access-2' }),
      request('GET', url(c.query), undefined, { authorization: 'Bearer fixture-access-999' }),
      request('GET', url(c.query), undefined, { 'x-haveapi-oauth2-token': 'fixture-access-1' }),
      request('POST', url(c.query), undefined, headers), request('GET', c.path + '/other?' + new URLSearchParams(c.query), undefined, headers),
      request('GET', url(c.query), {}, headers), request('GET', url(c.query), null, headers),
      request('GET', url({ ...c.query, extra: 'extra' }), undefined, headers),
      ...c.invalid.map((query) => request('GET', url(query), undefined, headers))];
    for (const key of Object.keys(c.query)) {
      invalid.push(request('GET', url({ ...c.query, [key]: 'unsupported' }), undefined, headers));
      invalid.push(request('GET', url(c.query) + '&' + new URLSearchParams({ [key]: c.query[key] }), undefined, headers));
    }
    for (const incoming of invalid) {
      const scenario = new Scenario('0250-list-fresh-negative', withSession(c.factory()));
      const counts = scenario.result().counts, state = structuredClone(scenario.state);
      assert.equal(counts[c.id], 0);
      assert.equal((await scenario.dispatch(incoming)).status, 599);
      assert.deepEqual(scenario.result().counts, counts); assert.deepEqual(scenario.state, state);
    }
    const scenario = new Scenario('0250-list-positive', withSession(c.factory()));
    const state = structuredClone(scenario.state), counts = scenario.result().counts;
    for (const [query, identity] of [[c.query, headers], ...c.legacy.map((query) => [query, { authorization: 'Bearer fixture-access-2' }])]) {
      const reply = await scenario.dispatch(request('GET', url(query), undefined, identity));
      assert.equal(reply.status, 200); assert.equal(reply.json.response[c.output].length, c.size);
      assert.equal(reply.json.response._meta.total_count, c.size);
      if (c.output === 'addresses') for (const row of reply.json.response.addresses) {
        assert.deepEqual(row._meta.path_params, [1501, row.id]); assert.equal(row._meta.resolved, true);
        assert.equal(typeof row.original_user_id, 'number'); assert.equal(typeof row.address, 'string');
        assert.equal(row.protection, 'eligible');
      }
    }
    assert.deepEqual(scenario.state, state);
    assert.deepEqual(scenario.result().counts, { ...counts, [c.id]: c.legacy.length + 1 });
    const route = scenario.routes.find((row) => row.id === c.id);
    assert.equal(route.min, 1); assert.equal(route.max, 100); assert.equal(route.after, undefined);
  }
});

test('0250 package CRUD preserves exact guards state and counts with typed empty DELETE namespaces', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const definition = adminCluster(), c = definition.fixtures.clusterAdmin.resourcePackage;
  const headers = { authorization: 'Bearer fixture-access-1' };
  const mutations = [
    ['package.create', 'POST', '/v7.0/cluster_resource_packages', { cluster_resource_package: { label: c.label } }],
    ['package.edit', 'PUT', '/v7.0/cluster_resource_packages/72', { cluster_resource_package: { label: c.updatedLabel } }],
    ['package.item.create', 'POST', '/v7.0/cluster_resource_packages/72/items', { item: { cluster_resource: 71, value: 2 } }],
    ['package.item.edit', 'PUT', '/v7.0/cluster_resource_packages/72/items/73', { item: { value: 3 } }],
    ['package.item.delete', 'DELETE', '/v7.0/cluster_resource_packages/72/items/73', {}],
    ['package.delete', 'DELETE', '/v7.0/cluster_resource_packages/72', {}],
  ];
  async function ready(index) {
    const scenario = new Scenario('0250-package-ready', withSession(adminCluster()));
    for (const [, method, path, body] of mutations.slice(0, index)) assert.equal((await scenario.dispatch(request(method, path, body, headers))).status, 200);
    return scenario;
  }
  async function rejects(scenario, incoming) {
    const counts = scenario.result().counts, state = structuredClone(scenario.state);
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    assert.deepEqual(scenario.result().counts, counts); assert.deepEqual(scenario.state, state);
  }
  for (const index of [4, 5]) {
    const [id, method, path] = mutations[index];
    for (const incoming of [request(method, path, undefined, headers), request(method, path, null, headers),
      request(method, path, { extra: true }, headers), request(method, path + '?extra=true', {}, headers),
      request('POST', path, {}, headers), request(method, path + '/other', {}, headers),
      request(method, path, {}), request(method, path, {}, { authorization: 'Bearer fixture-access-2' })]) {
      await rejects(await ready(index), incoming);
    }
    await rejects(await ready(index - 1), request(method, path, {}, headers));
    const scenario = await ready(index), route = scenario.routes.find((row) => row.id === id);
    assert.equal(route.min, 1); assert.equal(route.max, 1); assert.deepEqual(route.after, [mutations[index - 1][0]]);
    const reply = await scenario.dispatch(request(method, path, {}, headers));
    assert.equal(reply.status, 200);
    const namespace = index === 4 ? 'item' : 'cluster_resource_package';
    assert.deepEqual(reply.json, ok({ [namespace]: {} }));
    assert.deepEqual(scenario.state[index === 4 ? 'items' : 'packages'], []);
    await rejects(scenario, request(method, path, {}, headers));
  }
  const scenario = await ready(0);
  for (const [index, [id, method, path, body]] of mutations.entries()) {
    assert.equal((await scenario.dispatch(request(method, path, body, headers))).status, 200);
    assert.equal(scenario.result().counts[id], 1);
    if (index < 4) {
      const rows = await scenario.dispatch(request('GET', '/v7.0/cluster_resource_packages/72/items?_meta[includes]=cluster_resource', undefined, headers));
      const items = rows.json.response.items;
      assert.equal(items.length, index < 2 ? 0 : 1);
      if (items.length) {
        assert.equal(items[0].id, 73); assert.deepEqual(items[0]._meta.path_params, [72, 73]);
        assert.equal(items[0].value, index === 2 ? 2 : 3); assert.equal(items[0].cluster_resource.id, 71);
        assert.equal(items[0].cluster_resource.label, c.resourceLabel);
      }
    }
  }
  assert.deepEqual(scenario.state.items, []); assert.deepEqual(scenario.state.packages, []);
  assert.equal(scenario.result().rejected, 0);
});

test('0258 misc environment selector has exact admin read guards and preserves fresh state on rejection', async () => {
  const { miscPages } = require('./mock/scenarios/misc-pages.cjs');
  const headers = { authorization: 'Bearer fixture-access-1' };
  const path = '/v7.0/environments';
  const invalid = [request('GET', path),
    request('GET', path, undefined, { authorization: 'Bearer fixture-access-2' }),
    request('GET', path, undefined, { authorization: 'Bearer fixture-access-999' }),
    request('GET', path, undefined, { 'x-haveapi-oauth2-token': 'fixture-access-1' }),
    request('POST', path, undefined, headers), request('GET', path + '/other', undefined, headers),
    request('GET', path + '?environment[limit]=0', undefined, headers),
    request('GET', path + '?_meta[includes]=environment', undefined, headers),
    request('GET', path + '?extra=1&extra=1', undefined, headers),
    request('GET', path, {}, headers), request('GET', path, null, headers)];
  async function rejected(scenario, incoming) {
    const counts = scenario.result().counts, state = structuredClone(scenario.state);
    assert.equal(counts['misc.environments'], 0);
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    assert.deepEqual(scenario.result().counts, counts); assert.deepEqual(scenario.state, state);
  }
  await rejected(new Scenario('0258-order-negative', withSession(miscPages())), request('GET', path, undefined, headers));
  for (const incoming of invalid) {
    const scenario = new Scenario('0258-fresh-negative', withSession(miscPages()));
    assert.equal((await scenario.dispatch(request('GET', '/v7.0/ip_addresses/52', undefined, headers))).status, 200);
    await rejected(scenario, incoming);
  }
  const definition = miscPages(), scenario = new Scenario('0258-selector-order', withSession(definition));
  const state = structuredClone(scenario.state), counts = scenario.result().counts;
  const route = scenario.routes.find((row) => row.id === 'misc.environments');
  assert.equal(route.method, 'GET'); assert.equal(route.path, path); assert.deepEqual(route.query, {});
  assert.equal(route.body, null); assert.deepEqual(route.headers, headers);
  assert.equal(route.min, 1); assert.equal(route.max, 1); assert.deepEqual(route.after, ['misc.ip']);
  const ip = await scenario.dispatch(request('GET', '/v7.0/ip_addresses/52', undefined, headers));
  assert.equal(ip.status, 200);
  const reply = await scenario.dispatch(request('GET', path, undefined, headers));
  assert.equal(reply.status, 200); assert.equal(reply.json.response._meta.total_count, 1);
  const [environment] = reply.json.response.environments;
  assert.equal(environment.id, 11); assert.equal(Number.isInteger(environment.id), true);
  assert.equal(environment, definition.routes.find((row) => row.id === 'info.resources').response.json.response.cluster_resources[0].environment);
  for (const field of ['label', 'domain', 'description']) assert.equal(typeof environment[field], 'string');
  assert.deepEqual(environment._meta, { resolved: true, path_params: [11] });
  const hosts = await scenario.dispatch(request('GET', '/v7.0/host_ip_addresses?host_ip_address[ip_address]=52', undefined, headers));
  assert.equal(hosts.status, 200); assert.equal(hosts.json.response.host_ip_addresses[0].id, 53);
  assert.deepEqual(scenario.result().requests.map((row) => row.id), ['misc.ip', 'misc.environments', 'misc.hosts']);
  assert.deepEqual(scenario.result().counts, { ...counts, 'misc.ip': 1, 'misc.environments': 1, 'misc.hosts': 1 });
  const hostsRoute = scenario.routes.find((row) => row.id === 'misc.hosts');
  assert.equal(hostsRoute.min, 1); assert.equal(hostsRoute.max, 30); assert.equal(hostsRoute.after, undefined);
  const exhaustedCounts = scenario.result().counts;
  assert.equal((await scenario.dispatch(request('GET', path, undefined, headers))).status, 599);
  assert.deepEqual(scenario.result().counts, exhaustedCounts); assert.deepEqual(scenario.state, state);
});

test('0258 misc environment index copies only the admin action array and keeps legacy host reads', async () => {
  const { miscPages } = require('./mock/scenarios/misc-pages.cjs');
  const { supportSeed } = require('./mock/scenarios/support-pages.cjs');
  const definition = miscPages(), { admin, user } = definition.session.actionsByRole;
  assert.deepEqual(supportSeed().actions.environment, ['show']);
  assert.deepEqual(user.environment, ['show']); assert.deepEqual(admin.environment, ['show', 'index']);
  assert.notEqual(admin.environment, user.environment);
  const member = metadata({ role: 'user', actions: user }).response.resources.environment;
  const owning = metadata({ role: 'admin', actions: admin }).response.resources.environment;
  assert.deepEqual(Object.keys(member.actions), ['show']);
  assert.deepEqual(Object.keys(owning.actions), ['show', 'index']);
  assert.equal(owning.actions.index.method, 'GET'); assert.equal(owning.actions.index.path, '/v7.0/environments');
  assert.equal(owning.actions.index.output.layout, 'object_list');
  assert.equal(owning.actions.index.output.namespace, 'environments');
  assert.equal(owning.actions.index.input.namespace, 'environment');
  const scenario = new Scenario('0258-legacy-hosts', withSession(miscPages()));
  const state = structuredClone(scenario.state);
  for (const query of [{}, { 'host_ip_address[ip_address]': '52' },
    { 'host_ip_address[limit]': '25' }, { 'host_ip_address[limit]': '100', '_meta[includes]': 'user,vps' }]) {
    const reply = await scenario.dispatch(request('GET', '/v7.0/host_ip_addresses?' + new URLSearchParams(query), undefined,
      { authorization: 'Bearer fixture-access-2' }));
    assert.equal(reply.status, 200); assert.equal(reply.json.response.host_ip_addresses[0].id, 53);
  }
  assert.equal(scenario.result().counts['misc.hosts'], 4); assert.equal(scenario.result().counts['misc.environments'], 0);
  assert.deepEqual(scenario.state, state);
});

test('0268 advisory update CRUD keeps its resolved parent and typed delete with exact guards', async () => {
  const { securityAdvisories } = require('./mock/scenarios/security-advisories.cjs');
  const headers = { authorization: 'Bearer fixture-access-1' };
  const iso = (value) => value.replace(' ', 'T') + ':00+00:00';
  const ui = securityAdvisories().fixtures.securityAdvisories.uiCreate;
  const parent = { security_advisory: { name: ui.name, published_at: iso(ui.publishedAt),
    en_summary: ui.summary, cs_summary: `${ui.summary} cs`, en_description: ui.description,
    cs_description: `${ui.description} cs`, en_response: ui.response, cs_response: `${ui.response} cs` } };
  const create = { security_advisory_update: { security_advisory: 205, send_mail: false,
    published_at: `${ui.editedPublishedAt.replace(' ', 'T')}:37+00:00`,
    en_summary: ui.updateSummary, cs_summary: `${ui.updateSummary} cs`,
    en_message: ui.updateMessage, cs_message: `${ui.updateMessage} cs` } };
  const edit = { security_advisory_update: { en_summary: ui.editedUpdateSummary,
    cs_summary: `${ui.editedUpdateSummary} cs`, en_message: ui.editedUpdateMessage,
    cs_message: `${ui.editedUpdateMessage} cs` } };
  const path = '/v7.0/security_advisory_updates', item = path + '/1001';
  const list = (id) => path + '?' + new URLSearchParams({ 'security_advisory_update[security_advisory]': String(id), '_meta[includes]': 'reported_by' });
  const mutations = [['advisory.update.create', 'POST', path, create],
    ['advisory.update.edit', 'PUT', item, edit], ['advisory.update.delete', 'DELETE', item, {}]];
  async function ready(index) {
    const scenario = new Scenario('0268-fresh-update', withSession(securityAdvisories()));
    assert.equal((await scenario.dispatch(request('POST', '/v7.0/security_advisories', parent, headers))).status, 200);
    for (const [, method, url, body] of mutations.slice(0, index)) assert.equal((await scenario.dispatch(request(method, url, body, headers))).status, 200);
    return scenario;
  }
  async function rejects(scenario, incoming) {
    const counts = scenario.result().counts, state = structuredClone(scenario.state);
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    assert.deepEqual(scenario.result().counts, counts); assert.deepEqual(scenario.state, state);
  }
  for (const [index, [, method, url, body]] of mutations.entries()) {
    for (const incoming of [request(method, url, body),
      request(method, url, body, { authorization: 'Bearer fixture-access-2' }),
      request(method, url, body, { authorization: 'Bearer fixture-access-999' }),
      request(method, url, undefined, headers), request(method, url, null, headers),
      request(method, url, { ...body, extra: true }, headers),
      request(method, url + '?extra=true', body, headers), request(method, url + '/other', body, headers),
      request('PATCH', url, body, headers)]) {
      await rejects(await ready(index), incoming);
    }
    if (index) await rejects(await ready(index - 1), request(method, url, body, headers));
    const scenario = await ready(index);
    assert.equal((await scenario.dispatch(request(method, url, body, headers))).status, 200);
    await rejects(scenario, request(method, url, body, headers));
  }
  for (const security_advisory of [201, 202, null, { id: 205 }]) {
    await rejects(await ready(0), request('POST', path,
      { security_advisory_update: { ...create.security_advisory_update, security_advisory } }, headers));
  }
  const scenario = await ready(0), initialCounts = scenario.result().counts;
  for (const [id] of mutations) {
    const route = scenario.routes.find((row) => row.id === id);
    assert.equal(route.min, 1); assert.equal(route.max, 1); assert.deepEqual(route.headers, headers);
  }
  assert.deepEqual(scenario.routes.find((row) => row.id === 'advisory.update.edit').after, ['advisory.update.create']);
  assert.deepEqual(scenario.routes.find((row) => row.id === 'advisory.update.delete').after, ['advisory.update.edit']);
  function rowMatches(row, edited) {
    assert.equal(row.id, 1001); assert.deepEqual(row._meta, { resolved: true, path_params: [1001] });
    assert.equal(row.security_advisory, scenario.state.rows[205]);
    assert.equal(row.security_advisory.id, 205); assert.deepEqual(row.security_advisory._meta, { resolved: true, path_params: [205] });
    assert.equal(row.reported_by.id, 1); assert.equal(typeof row.reporter_name, 'string');
    for (const field of ['en_summary', 'cs_summary', 'en_message', 'cs_message']) {
      assert.equal(row[field], (edited ? edit : create).security_advisory_update[field]);
    }
    assert.equal(row.published_at, create.security_advisory_update.published_at); assert.equal(row.send_mail, false);
  }
  let reply = await scenario.dispatch(request('POST', path, create, headers));
  assert.equal(reply.status, 200); rowMatches(reply.json.response.security_advisory_update, false);
  for (const [edited, stage] of [[false, 'created'], [true, 'edited']]) {
    if (edited) { reply = await scenario.dispatch(request('PUT', item, edit, headers)); assert.equal(reply.status, 200); rowMatches(reply.json.response.security_advisory_update, true); }
    reply = await scenario.dispatch(request('GET', list(205), undefined, headers));
    assert.equal(reply.status, 200); assert.equal(reply.json.response._meta.total_count, 1);
    assert.equal(reply.json.response.security_advisory_updates.length, 1); rowMatches(reply.json.response.security_advisory_updates[0], edited);
    reply = await scenario.dispatch(request('GET', item, undefined, headers));
    assert.equal(reply.status, 200); rowMatches(reply.json.response.security_advisory_update, edited);
    reply = await scenario.dispatch(request('GET', list(201), undefined, headers));
    assert.equal(reply.status, 200); assert.deepEqual(reply.json.response.security_advisory_updates, [], stage);
    rowMatches(scenario.state.updates[0], edited);
  }
  reply = await scenario.dispatch(request('DELETE', item, {}, headers));
  assert.equal(reply.status, 200); assert.deepEqual(reply.json, ok({ security_advisory_update: {} }));
  assert.deepEqual(scenario.state.updates, []);
  reply = await scenario.dispatch(request('GET', list(205), undefined, headers));
  assert.equal(reply.status, 200); assert.equal(reply.json.response._meta.total_count, 0); assert.deepEqual(reply.json.response.security_advisory_updates, []);
  for (const [id] of mutations) assert.equal(scenario.result().counts[id], initialCounts[id] + 1);
  assert.equal(scenario.result().counts['advisory.create'], 1); assert.equal(scenario.result().rejected, 0);
});

test('0271 location-network creates and edit reads preserve exact owning contracts', async () => {
 const {adminCluster}=require('./mock/scenarios/admin-cluster.cjs');
 const make=()=>{const definition=adminCluster();return {definition,scenario:new Scenario('0271-admin',definition)};};
 const incoming=(method,url,body,owner=1)=>request(method,url,body,{authorization:`Bearer fixture-access-${owner}`});
 const create=net=>({location_network:{network:String(net),location:'22',primary:false,priority:'41',autopick:true,userpick:true}});
 const edited=priority=>({location_network:{primary:false,priority,autopick:true,userpick:false}});
 const query=values=>'?'+new URLSearchParams(values);
 const rejected=async(s,req)=>{const counts=structuredClone(s.result().counts),state=structuredClone(s.state);assert.equal((await s.dispatch(req)).status,599);assert.deepEqual(s.result().counts,counts);assert.deepEqual(s.state,state);};
 for(const [id,net,priority]of [[82,51,42],[83,52,43]]){
  for(const fields of [{priority:1},{network:53},{location:12},{primary:true},{autopick:false},{userpick:[]},{extra:true},{priority:null}]){
   const {scenario}=make();const body=create(net);Object.assign(body.location_network,fields);await rejected(scenario,incoming('POST','/v7.0/location_networks',body));
  }
  const missing=create(net);delete missing.location_network.autopick;
  await rejected(make().scenario,incoming('POST','/v7.0/location_networks',missing));
  await rejected(make().scenario,incoming('POST','/v7.0/location_networks',{network:create(net).location_network}));
  await rejected(make().scenario,incoming('PUT',`/v7.0/location_networks/${id}`,edited(priority)));
 }
 const {definition,scenario}=make(),base=structuredClone(definition.state.locationNetworks[0]);
 for(const [id,net,priority]of [[82,51,42],[83,52,43]]){
  const created=await scenario.dispatch(incoming('POST','/v7.0/location_networks',create(net)));
  assert.equal(created.status,200);assert.equal(created.json.response.location_network.id,id);assert.equal(String(created.json.response.location_network.priority),'41');
  assert.equal(created.json.response.location_network.network.id,net);assert.equal(created.json.response.location_network.location.id,22);
  await rejected(scenario,incoming('POST','/v7.0/location_networks',create(net)));
  const listed=await scenario.dispatch(incoming('GET','/v7.0/location_networks'+query({'location_network[network]':net,'location_network[location]':22,'_meta[includes]':'network'})));
  assert.equal(listed.status,200);assert.deepEqual(listed.json.response.location_networks.map(r=>r.id),[id]);
  const show=`/v7.0/location_networks/${id}`,modern=show+query({'_meta[includes]':'location,network'});
  for(const req of [incoming('GET',modern,undefined,2),incoming('GET',modern,undefined,3),request('GET',modern),
   request('GET',modern,undefined,{authorization:'Bearer unknown'}),
   incoming('GET',modern,{}),{...incoming('GET',modern),rawBody:'null'},incoming('GET',modern+'&extra=1'),
   incoming('GET',show+query({'_meta[includes]':'network'})),incoming('GET',show+query({'location_network[limit]':500}))])await rejected(scenario,req);
  for(const values of [{},{'_meta[includes]':'network,location'},{'_meta[includes]':'location,network'}]){
   const reply=await scenario.dispatch(incoming('GET',show+query(values)));assert.equal(reply.status,200);assert.equal(reply.json.response.location_network.id,id);
  }
  const updated=await scenario.dispatch(incoming('PUT',show,edited(priority)));assert.equal(updated.status,200);
  await rejected(scenario,incoming('PUT',show,edited(priority)));
  const readback=await scenario.dispatch(incoming('GET',modern));assert.equal(readback.status,200);assert.equal(readback.json.response.location_network.priority,priority);
  const route=scenario.routes.find(r=>r.id===`location-network.${id}`);assert.equal(route.min,1);assert.equal(route.max,100);
  for(const suffix of ['create','edit']){const r=scenario.routes.find(r=>r.id===`location-network.${id}.${suffix}`);assert.equal(r.min,1);assert.equal(r.max,1);assert.equal(r.count,1);}
  assert.deepEqual(definition.state.locationNetworks[0],base);assert.equal(base.priority,1);
 }
 await rejected(scenario,incoming('GET','/v7.0/location_networks'+query({'_meta[includes]':'location,network'})));
});

test('0271 request-address defaults stay owner-specific finite and legacy-compatible', async () => {
 const {networkingDns}=require('./mock/scenarios/networking-dns.cjs');
 const make=()=>{const definition=networkingDns('networking');return {definition,scenario:new Scenario('0271-network',definition)};};
 const incoming=(method,url,body,owner=1)=>request(method,url,body,{authorization:`Bearer fixture-access-${owner}`});
 const query=values=>'?'+new URLSearchParams(values),modern={'address[limit]':'500','address[from_id]':'0'};
 const rejected=async(s,req)=>{const counts=structuredClone(s.result().counts),state=structuredClone(s.state);assert.equal((await s.dispatch(req)).status,599);assert.deepEqual(s.result().counts,counts);assert.deepEqual(s.state,state);};
 for(const [id,owner]of [[1503,3],[1502,2]]){
  const base=`/v7.0/ip_release_requests/${id}/addresses`;
  for(const values of [{'address[limit]':'500'},{...modern,'address[limit]':'501'},{...modern,'address[from_id]':'1'},
   {...modern,extra:'1'},{...modern,'_meta[count]':'true'},{'ip_release_request[limit]':'500','ip_release_request[from_id]':'0'}])await rejected(make().scenario,incoming('GET',base+query(values),undefined,owner));
  for(const req of [incoming('GET',base+query(modern),undefined,1),incoming('GET',base+query(modern),undefined,owner===3?2:3),request('GET',base+query(modern)),
   request('GET',base+query(modern),undefined,{authorization:'Bearer unknown'}),
   incoming('GET',base+query(modern),{},owner),{...incoming('GET',base+query(modern),undefined,owner),rawBody:'null'}])await rejected(make().scenario,req);
 }
 const {definition,scenario}=make(),ips=definition.fixtures.networking.ipAddresses;
 const ids=['release_reason','release_assigned','release_exempt','release_other_owner'].map(k=>ips[k].id);
 const call=async(method,url,body,owner=1)=>{const reply=await scenario.dispatch(incoming(method,url,body,owner));assert.equal(reply.status,200);return reply;};
 await call('GET','/v7.0/ip_release_campaigns/candidates');
 await call('POST','/v7.0/ip_release_campaigns',{ip_release_campaign:{deadline:'2099-01-01T12:00:00+00:00',allow_keep:true,addresses:ids}});
 for(const fields of [{addresses:ids,remove:false,reason:' '},{addresses:ids,remove:false,reason:'Batch reservation <script>window.unexpected = true</script>'},{addresses:ids,remove:true}])await call('POST','/v7.0/ip_release_campaigns/1501/exempt',{ip_release_campaign:fields});
 await call('POST','/v7.0/ip_release_campaigns/1501/notify',{ip_release_campaign:{event:'requested'}});
 await call('POST','/v7.0/ip_release_campaigns/1501/exempt',{ip_release_campaign:{addresses:ids.slice(2),remove:false,reason:'Approved reservation'}});
 assert.deepEqual(definition.state.mutations,['campaign-create','exempt-blank-error','exempt-all','remove-exemptions','initial-notices','scoped-exemptions']);
 const state=structuredClone(definition.state);
 for(const [id,owner,count]of [[1503,3,1],[1502,2,3]]){
  const base=`/v7.0/ip_release_requests/${id}/addresses`,parent=await call('GET',`/v7.0/ip_release_requests/${id}`,undefined,owner);
  assert.equal(parent.json.response.ip_release_request.original_user_id,owner);
  const reply=await call('GET',base+query(modern),undefined,owner),rows=reply.json.response.addresses;
  assert.equal(rows.length,count);assert.equal(reply.json.response._meta.total_count,count);
  assert.deepEqual(rows.map(r=>r.id),definition.state.campaignAddresses.filter(r=>r.original_user_id===owner).map(r=>r.id));
  for(const row of rows){assert.equal(row.original_user_id,owner);assert.deepEqual(row._meta.path_params,[id,row.id]);}
  for(const values of [{},{'address[from_id]':'0'},{'address[limit]':'25'},{'address[limit]':'100','address[from_id]':'0'}])assert.deepEqual((await call('GET',base+query(values),undefined,owner)).json,reply.json);
  const route=scenario.routes.find(r=>r.id===`request-addresses-${id}`);assert.equal(route.min,1);assert.equal(route.max,100);
  while(route.count<100)assert.deepEqual((await call('GET',base+query(modern),undefined,owner)).json,reply.json);
  await rejected(scenario,incoming('GET',base+query(modern),undefined,owner));assert.equal(route.count,100);
 }
 for(const [pathName,namespace]of [['ip_release_campaigns','ip_release_campaign'],['ip_release_campaigns/1501/notices','notice']])await rejected(scenario,incoming('GET','/v7.0/'+pathName+query({[namespace+'[limit]']:'500',[namespace+'[from_id]']:'0'})));
 assert.deepEqual(definition.state,state);
});


test('0281 misc console document assets and passive feed preserve strict public transport', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { miscPages } = require('./mock/scenarios/misc-pages.cjs');
  const { consoleRoutes } = require('./mock/console.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-misc-console-'));
  const prior = process.env.VPSADMIN_CONSOLE_FIXTURE_DIR;
  const assets = ['xterm.css', 'simple-keyboard.css', 'keyboard.css', 'xterm.js', 'addon-fit.js', 'console.js', 'simple-keyboard.js', 'keyboard.js', 'haveapi-client.js'];
  fs.writeFileSync(path.join(directory, 'console.html'), '<div>__FIXTURE_VPS_ID__ __FIXTURE_SESSION__</div>');
  for (const asset of assets) fs.writeFileSync(path.join(directory, asset), `sentinel:${asset}`);
  process.env.VPSADMIN_CONSOLE_FIXTURE_DIR = directory;
  const host = { host: 'console.vpsadmin.test' };
  const parentOrigin = 'parent_origin=http%3A%2F%2Fwebui.vpsadmin.test';
  const page = `/console/101?session=fixture-console-101&${parentOrigin}`;
  const assetUrl = (asset) => '/' + asset + (asset.startsWith('simple-keyboard.') ? '' : '?0');
  const incoming = (method, url, rawBody = '', headers = {}) => ({ method, url, rawBody, headers: { ...host, ...headers } });
  const feed = (fields = {}, headers = {}, url = '/console/feed/101') => incoming('POST', url,
    new URLSearchParams({ width: '80', height: '24', keys: '', session: 'fixture-console-101', ...fields }).toString(),
    { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', 'cache-control': 'no-cache', ...headers });
  const fresh = () => new Scenario('0281-misc-console', miscPages());
  const accept = async (scenario, req) => { const reply = await scenario.dispatch(req); assert.equal(reply.status, 200); return reply; };
  const token = (scenario) => accept(scenario, request('POST', '/v7.0/vpses/101/console_token', {}, { authorization: 'Bearer fixture-access-1' }));
  const ready = async (withPage = true) => { const scenario = fresh(); await token(scenario); if (withPage) await accept(scenario, incoming('GET', page)); return scenario; };
  const reject = async (scenario, req) => {
    const counts = structuredClone(scenario.result().counts), state = structuredClone(scenario.state), rejected = scenario.result().rejected;
    assert.equal((await scenario.dispatch(req)).status, 599);
    assert.deepEqual(scenario.result().counts, counts); assert.deepEqual(scenario.state, state);
    assert.equal(scenario.result().rejected, rejected + 1);
  };
  try {
    for (const loads of [1, 2]) {
      const scenario = fresh(); const originalState = structuredClone(scenario.state);
      const issued = await token(scenario); assert.equal(issued.json.response.console_token.token, 'fixture-console-101');
      const tokenRoute = scenario.routes.find((route) => route.id === 'console.token');
      assert.deepEqual(tokenRoute.body, {}); assert.equal(tokenRoute.min, 1); assert.equal(tokenRoute.max, 1);
      assert.deepEqual(tokenRoute.headers, { authorization: 'Bearer fixture-access-1' });
      for (let i = 0; i < loads; i += 1) {
        const document = await accept(scenario, incoming('GET', page));
        assert.equal(document.headers['content-type'], 'text/html'); assert.equal(document.body, '<div>101 fixture-console-101</div>');
        for (const asset of assets) {
          const response = await accept(scenario, incoming('GET', assetUrl(asset)));
          assert.equal(response.body, `sentinel:${asset}`);
          assert.equal(response.headers['content-type'], asset.endsWith('.css') ? 'text/css' : 'application/javascript');
        }
      }
      const idle = await accept(scenario, feed()); assert.equal(idle.json.session, true);
      assert.equal(Buffer.from(idle.json.data, 'base64').toString(), 'fixture login: ');
      assert.deepEqual(scenario.state, originalState); assert.equal(scenario.result().rejected, 0);
      assert(!scenario.routes.some((route) => route.id.startsWith('console.101.input-')));
      const publicRoutes = scenario.routes.filter((route) => route.id.startsWith('console.101.'));
      assert.equal(publicRoutes.length, 11);
      for (const route of publicRoutes) {
        assert.equal(route.headers.authorization, undefined); assert.equal(route.min, route.id.endsWith('.page') ? 1 : 0);
        assert.equal(route.max, route.id.endsWith('.feed') ? 1200 : 2);
      }
      assert(scenario.result().missing.some((row) => row.id === 'userdata.create'));
      assert.equal(scenario.result().ok, false, 'focused console dispatch does not satisfy whole-misc minima');
    }
    const uppercase = await ready();
    const uppercaseState = structuredClone(uppercase.state), uppercaseCounts = structuredClone(uppercase.result().counts);
    const uppercaseIdle = await accept(uppercase, feed({}, { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' }));
    assert.equal(uppercaseIdle.json.session, true);
    assert.equal(Buffer.from(uppercaseIdle.json.data, 'base64').toString(), 'fixture login: ');
    assert.deepEqual(uppercase.state, uppercaseState);
    assert.deepEqual(uppercase.result().counts, { ...uppercaseCounts, 'console.101.feed': 1 });
    assert.equal(uppercase.result().rejected, 0);
    await reject(fresh(), incoming('GET', page));
    for (const req of [incoming('GET', assetUrl('xterm.js')), feed()]) await reject(await ready(false), req);
    for (const req of [
      incoming('GET', '/console/101'), incoming('GET', '/console/101?session=fixture-console-101'),
      incoming('GET', `/console/101?session=wrong&${parentOrigin}`),
      incoming('GET', page + `&${parentOrigin}`),
      incoming('GET', '/console/101?session=fixture-console-101&parent_origin=http%3A%2F%2Fother.test'),
      incoming('GET', page + '&session=fixture-console-101'), incoming('GET', page + '&extra=1'),
      incoming('GET', page, '', { host: 'api.vpsadmin.test' }), incoming('GET', page, '{}'), incoming('GET', page, 'null'),
      incoming('POST', page), incoming('GET', '/console/102?session=fixture-console-101'), incoming('GET', '/console/101/?session=fixture-console-101'),
      incoming('GET', page, '', { authorization: 'Bearer fixture-access-1' }), incoming('GET', page, '', { 'x-haveapi-oauth2-token': 'synthetic' }),
      incoming('GET', page, '', { 'x-haveapi-auth-token': 'synthetic' }),
    ]) await reject(await ready(false), req);
    for (const asset of assets) {
      const url = assetUrl(asset);
      for (const req of [incoming('GET', url + (url.includes('?') ? '&extra=1' : '?extra=1')),
        incoming('GET', '/' + asset + '?1'), incoming('GET', '/' + asset + '?0=wrong'),
        incoming('GET', url, '', { host: 'api.vpsadmin.test' }), incoming('GET', url, '{}'),
        incoming('GET', url, '', { authorization: 'Bearer fixture-access-1' }),
        incoming('GET', url, '', { 'x-haveapi-oauth2-token': 'synthetic' }),
        incoming('GET', url, '', { 'x-haveapi-auth-token': 'synthetic' })]) await reject(await ready(), req);
    }
    for (const req of [feed({ keys: 'root\n' }), feed({ keys: '\n' }), feed({ session: 'wrong' }), feed({ extra: '1' }),
      feed({ width: '-1' }), feed({}, {}, '/console/feed/101?extra=1'), feed({}, { host: 'api.vpsadmin.test' }),
      ...['application/x-www-form-urlencoded', 'application/x-www-form-urlencoded; charset=ascii',
        'text/plain; charset=UTF-8', 'application/x-www-form-urlencoded; charset=Utf-8',
        'application/x-www-form-urlencoded; charset=UTF-8; extra=1',
        'application/x-www-form-urlencoded; charset=utf-8; charset=UTF-8',
        'application/x-www-form-urlencoded; charset=UTF-8 ',
        ['application/x-www-form-urlencoded; charset=utf-8', 'application/x-www-form-urlencoded; charset=UTF-8']]
        .map((contentType) => feed({}, { 'content-type': contentType })),
      { ...feed(), rawBody: new URLSearchParams({ width: '80', height: '24', keys: '' }).toString() },
      { ...feed(), rawBody: feed().rawBody + '&session=fixture-console-101' },
      { ...feed(), rawBody: feed().rawBody + '&keys=' },
      feed({}, { 'content-type': 'application/json' }), feed({}, { 'cache-control': 'cached' }),
      feed({}, { authorization: 'Bearer fixture-access-1' }), feed({}, { 'x-haveapi-oauth2-token': 'synthetic' }),
      feed({}, { 'x-haveapi-auth-token': 'synthetic' })]) await reject(await ready(), req);
    const exhausted = await ready(); await accept(exhausted, incoming('GET', page)); await reject(exhausted, incoming('GET', page));
    for (const asset of assets) { await accept(exhausted, incoming('GET', assetUrl(asset))); await accept(exhausted, incoming('GET', assetUrl(asset))); await reject(exhausted, incoming('GET', assetUrl(asset))); }
    for (let i = 0; i < 1200; i += 1) await accept(exhausted, feed());
    await reject(exhausted, feed()); await reject(exhausted, request('POST', '/v7.0/vpses/101/console_token', {}, { authorization: 'Bearer fixture-access-1' }));
    for (const id of [402, 405]) {
      const scenario = new Scenario(`0281-unchanged-console-${id}`, { routes: consoleRoutes({ vpsId: id, required: true, ...(id === 405 ? { password: 'Abcd2345' } : {}) }) });
      const doc = await accept(scenario, request('GET', `/console/${id}?session=fixture-console-${id}&${parentOrigin}`));
      assert.equal(doc.body, `<div>${id} fixture-console-${id}</div>`);
      assert.equal(scenario.routes.find((route) => route.id === `console.${id}.page`).max, 40);
      assert.equal(scenario.routes.find((route) => route.id === `console.${id}.feed`).max, 1200);
      assert.equal(scenario.routes.filter((route) => route.id.includes('.input-')).length, 3);
      await accept(scenario, request('POST', `/console/feed/${id}`, { width: '80', height: '24', keys: '', session: `fixture-console-${id}` }));
    }
  } finally {
    if (prior === undefined) delete process.env.VPSADMIN_CONSOLE_FIXTURE_DIR;
    else process.env.VPSADMIN_CONSOLE_FIXTURE_DIR = prior;
    fs.rmSync(directory, { recursive: true });
  }
});

test('0290 networking retains only admin attempt show and its normal release continuation', async () => {
 const {networkingDns}=require('./mock/scenarios/networking-dns.cjs');
 const definition=networkingDns('networking'),scenario=new Scenario('0290-release-continuation',definition);
 const {ip_release_request,...common}=definition.session.actionsByRole.user;
 assert.deepEqual(ip_release_request,['index','show','keep']);
 assert.deepEqual(definition.session.actionsByRole.admin,{...common,ip_release_request:['index'],node:['index','show','overview_list'],network_interface_accounting:['index','user_top'],cluster:['full_stats'],
  ip_release_campaign:['index','show','candidates','create','update','exempt','notify','release'],'ip_release_campaign.address':['index'],
  'ip_release_campaign.attempt':['index','show'],'ip_release_campaign.notice':['index'],'ip_release_request.address':['index'],'ip_release_request.notice':['index']});
 assert.equal(Object.hasOwn(definition.session.actionsByRole.user,'ip_release_campaign.attempt'),false);
 assert.equal(Object.hasOwn(definition.session.actionsByRole,'anonymous'),false);
 const dns=networkingDns('dns');
 for(const role of ['user','admin'])assert.equal(Object.hasOwn(dns.session.actionsByRole[role],'ip_release_campaign.attempt'),false);
 assert.equal(Object.hasOwn(dns.session.actionsByRole,'anonymous'),false);
 assert.equal(definition.routes.some(r=>r.path==='/v7.0/ip_release_campaigns/1501/attempts/1801'),false);
 const incoming=(method,url,body,owner=1)=>request(method,url,body,{authorization:`Bearer fixture-access-${owner}`});
 const reject=async(s,req)=>{const counts=structuredClone(s.result().counts),state=structuredClone(s.state);assert.equal((await s.dispatch(req)).status,599);assert.deepEqual(s.result().counts,counts);assert.deepEqual(s.state,state);};
 const early=new Scenario('0290-release-order',networkingDns('networking'));
 await reject(early,incoming('POST','/v7.0/ip_release_campaigns/1501/release',{}));
 const ips=definition.fixtures.networking.ipAddresses;
 const ids=['release_reason','release_assigned','release_exempt','release_other_owner'].map(k=>ips[k].id);
 const call=async(method,url,body,owner=1)=>{const reply=await scenario.dispatch(incoming(method,url,body,owner));assert.equal(reply.status,200);return reply;};
 await call('GET','/v7.0/ip_release_campaigns/candidates');
 await call('POST','/v7.0/ip_release_campaigns',{ip_release_campaign:{deadline:'2099-01-01T12:00:00+00:00',allow_keep:true,addresses:ids}});
 for(const fields of [{addresses:ids,remove:false,reason:' '},{addresses:ids,remove:false,reason:'Batch reservation <script>window.unexpected = true</script>'},{addresses:ids,remove:true}])await call('POST','/v7.0/ip_release_campaigns/1501/exempt',{ip_release_campaign:fields});
 await call('POST','/v7.0/ip_release_campaigns/1501/notify',{ip_release_campaign:{event:'requested'}});
 await call('POST','/v7.0/ip_release_campaigns/1501/exempt',{ip_release_campaign:{addresses:ids.slice(2),remove:false,reason:'Approved reservation'}});
 await call('POST','/v7.0/ip_release_requests/1502/keep',{ip_release_request:{addresses:[ids[0]],reason:'Migration <script>window.unexpected = true</script>'}},2);
 await call('POST',`/v7.0/ip_addresses/${ids[1]}/assign`,{ip_address:{network_interface:definition.fixtures.networking.vps.ip_release.networkInterfaceId}},2);
 await call('PUT','/v7.0/ip_release_campaigns/1501',{ip_release_campaign:{deadline:'2099-01-01T12:00:00+00:00',allow_keep:false}});
 await call('POST','/v7.0/ip_release_campaigns/1501/notify',{ip_release_campaign:{event:'reminder'}});
 const release=await call('POST','/v7.0/ip_release_campaigns/1501/release',{});
 const attempt=release.json.response.ip_release_campaign;
 assert.equal(attempt.id,1801);assert.deepEqual(attempt._meta.path_params,[1501,1801]);assert.equal(attempt._meta.resolved,true);
 assert.equal(attempt.state,'released');assert.equal(attempt.ip_count,1);assert.equal(attempt.transaction_chain.id,1901);assert.equal(attempt.error,null);
 const shown=await call('GET','/v7.0/ip_release_campaigns/1501'),campaign=shown.json.response.ip_release_campaign;
 assert.equal(campaign.id,1501);assert.equal(campaign.closed_at,attempt.created_at);assert.equal(campaign.can_release,false);assert.equal(campaign.can_send_reminders,false);
 assert.equal(campaign.to_release_ip_count,0);assert.equal(campaign.kept_ip_count,3);assert.deepEqual(campaign.latest_release_attempt,attempt);
 const attempts=await call('GET','/v7.0/ip_release_campaigns/1501/attempts?'+new URLSearchParams({'attempt[limit]':'100','attempt[from_id]':'0'}));
 assert.deepEqual(attempts.json.response.attempts,[attempt]);assert.equal(attempts.json.response._meta.total_count,1);
 assert.equal(attempts.json.response.attempts[0].created_by_id,1);assert.equal(typeof attempts.json.response.attempts[0].created_by_login,'string');
 const addresses=await call('GET','/v7.0/ip_release_campaigns/1501/addresses?'+new URLSearchParams({'address[limit]':'500','address[from_id]':'0'}));
 assert.deepEqual(addresses.json.response.addresses.map(r=>r.id),ids);assert.deepEqual(addresses.json.response.addresses.map(r=>r.protection),['released','assigned','exempted','exempted']);
 assert.equal(addresses.json.response.addresses[0].last_result,'released');assert.equal(addresses.json.response.addresses[0].cleanup_state,'done');
 const notices=await call('GET','/v7.0/ip_release_campaigns/1501/notices?'+new URLSearchParams({'notice[limit]':'25','notice[from_id]':'0'}));
 assert.equal(notices.json.response._meta.total_count,2);assert.deepEqual(notices.json.response.notices.map(r=>r.event),['requested','reminder']);
 for(const row of notices.json.response.notices)assert.deepEqual(row._meta.path_params,[1501,row.id]);
 for(const row of Object.values(definition.state.apiReadback.ip_release_request)){assert.equal(row.closed_at,attempt.created_at);assert.equal(row.can_keep,false);assert.equal(row.can_assign,false);}
 assert.deepEqual(definition.state.mutations,['campaign-create','exempt-blank-error','exempt-all','remove-exemptions','initial-notices','scoped-exemptions','user-keep','assign-release-ip','disable-keep','reminder','release']);
 assert.equal(scenario.result().rejected,0);assert.equal(scenario.result().counts.release,1);
 for(const id of ['attempts','notices']){const route=scenario.routes.find(r=>r.id===id);assert.equal(route.min,1);assert.equal(route.max,100);assert.equal(route.count,1);}
 const route=scenario.routes.find(r=>r.id==='release');assert.equal(route.min,1);assert.equal(route.max,1);assert.deepEqual(route.after,['reminder']);
 await reject(scenario,incoming('POST','/v7.0/ip_release_campaigns/1501/release',{}));
 assert.equal(scenario.result().counts.release,1);assert.equal(definition.state.attempts.length,1);
});

test('0293 location-network edits retain unchecked userpick through both directions', async () => {
 const {adminCluster}=require('./mock/scenarios/admin-cluster.cjs');
 const incoming=(method,url,body,owner=1)=>request(method,url,body,{authorization:`Bearer fixture-access-${owner}`});
 const edited=priority=>({location_network:{primary:false,priority,autopick:true,userpick:false}});
 const reject=async(s,req)=>{const counts=structuredClone(s.result().counts),state=structuredClone(s.state);assert.equal((await s.dispatch(req)).status,599);assert.deepEqual(s.result().counts,counts);assert.deepEqual(s.state,state);};
 const definition=adminCluster(),scenario=new Scenario('0293-admin-edits',definition),base=structuredClone(definition.state.locationNetworks[0]);
 for(const [id,network,priority]of [[82,51,42],[83,52,43]]){
  const early=new Scenario('0293-edit-before-create',adminCluster());
  await reject(early,incoming('PUT',`/v7.0/location_networks/${id}`,edited(priority)));
  const created=await scenario.dispatch(incoming('POST','/v7.0/location_networks',{location_network:{network,location:22,primary:false,priority:41,autopick:true,userpick:true}}));
  assert.equal(created.status,200);assert.equal(created.json.response.location_network.id,id);assert.equal(created.json.response.location_network.userpick,true);
  const listed=await scenario.dispatch(incoming('GET','/v7.0/location_networks?'+new URLSearchParams({'location_network[network]':network,'location_network[location]':22,'_meta[includes]':'network'})));
  assert.equal(listed.status,200);assert.deepEqual(listed.json.response.location_networks.map(row=>row.id),[id]);
  const path=`/v7.0/location_networks/${id}`,show=path+'?'+new URLSearchParams({'_meta[includes]':'location,network'});
  const before=await scenario.dispatch(incoming('GET',show));assert.equal(before.status,200);assert.equal(before.json.response.location_network.userpick,true);
  for(const fields of [{userpick:true},{userpick:null},{userpick:[]},{primary:true},{priority:41},{autopick:false},{network},{extra:true}]){
   const body=edited(priority);Object.assign(body.location_network,fields);await reject(scenario,incoming('PUT',path,body));
  }
  const missing=edited(priority);delete missing.location_network.userpick;await reject(scenario,incoming('PUT',path,missing));
  await reject(scenario,incoming('PUT',path,{network:edited(priority).location_network}));
  // The new read shape has the existing role guard; PUT retains its original role contract.
  for(const owner of [2,3])await reject(scenario,incoming('GET',show,undefined,owner));
  const updated=await scenario.dispatch(incoming('PUT',path,edited(priority)));assert.equal(updated.status,200);assert.equal(updated.json.response.location_network.userpick,false);
  const returned=await scenario.dispatch(incoming('GET',show));assert.equal(returned.status,200);const row=returned.json.response.location_network;
  assert.equal(row.userpick,false);assert.equal(row.primary,false);assert.equal(row.autopick,true);assert.equal(row.priority,priority);assert.equal(row.network.id,network);assert.equal(row.location.id,22);
  await reject(scenario,incoming('PUT',path,edited(priority)));
  for(const suffix of ['create','edit']){const route=scenario.routes.find(r=>r.id===`location-network.${id}.${suffix}`);assert.equal(route.min,1);assert.equal(route.max,1);assert.equal(route.count,1);}
  assert.deepEqual(definition.state.locationNetworks[0],base);assert.equal(base.priority,1);assert.equal(base.userpick,true);
 }
});

test('0293 denied hidden advisories do not require unconsumed status reads', async () => {
 const {securityAdvisories}=require('./mock/scenarios/security-advisories.cjs');
 const definition=securityAdvisories(),scenario=new Scenario('0293-hidden-advisory-denials',definition),state=structuredClone(definition.state);
 const read=(id,owner)=>request('GET',`/v7.0/security_advisories/${id}`,undefined,{authorization:`Bearer fixture-access-${owner}`});
 for(const [id,statusId]of [[203,504],[204,505]]){
  assert.equal((await scenario.dispatch(read(id,2))).status,403);
  assert.equal(scenario.result().counts[`advisory.${id}.statuses`],0);
  assert.equal(scenario.result().missing.some(row=>row.id===`advisory.${id}.statuses`),false);
  const route=scenario.routes.find(r=>r.id===`advisory.${id}.statuses`);assert.equal(route.min,0);assert.equal(route.max,180);
  assert.equal(definition.state.statuses[id][0].id,statusId);assert.equal(definition.state.statuses[id][0].security_advisory.id,id);
  assert.equal(scenario.routes.find(r=>r.id===`advisory.${id}`).min,1);
  assert.equal(scenario.routes.find(r=>r.id===`advisory.${id}.cves`).min,id===204?1:2);
 }
 for(const id of [201,202,205]){
  const route=scenario.routes.find(r=>r.id===`advisory.${id}.statuses`);assert.equal(route.min,1);assert.equal(route.max,180);
  assert.ok(scenario.result().missing.some(row=>row.id===route.id));
  for(const suffix of ['updates','links'])assert.equal(scenario.routes.find(r=>r.id===`advisory.${id}.${suffix}`).min,1);
 }
 assert.deepEqual(definition.state,state);assert.equal(scenario.result().rejected,0);assert.ok(scenario.result().missing.length>0);
 const adminDefinition=securityAdvisories(),admin=new Scenario('0293-hidden-admin-statuses',adminDefinition),adminState=structuredClone(adminDefinition.state);
 for(const [id,statusId]of [[203,504],[204,505]]){
  assert.equal((await admin.dispatch(read(id,1))).status,200);
  const path=`/v7.0/security_advisories/${id}/node_statuses`,reply=await admin.dispatch(request('GET',path+'?'+new URLSearchParams({'_meta[includes]':'node'}),undefined,{authorization:'Bearer fixture-access-1'}));
  assert.equal(reply.status,200);assert.equal(reply.json.response._meta.total_count,1);const row=reply.json.response.node_statuses[0];
  assert.equal(row.id,statusId);assert.equal(row.security_advisory.id,id);assert.deepEqual(row._meta.path_params,[id,statusId]);assert.equal(row.node.id,13);
  for(const target of [path+'?'+new URLSearchParams({'_meta[includes]':'user'}),path+'?extra=1',`/v7.0/security_advisories/${id}/node_statuses/999`]){
   const counts=structuredClone(admin.result().counts);assert.equal((await admin.dispatch(request('GET',target,undefined,{authorization:'Bearer fixture-access-1'}))).status,599);assert.deepEqual(admin.result().counts,counts);assert.deepEqual(adminDefinition.state,adminState);
  }
 }
 assert.deepEqual(adminDefinition.state,adminState);
});

test('0307 assigned member VPS transaction page is exact bounded and separate from sidebar', async () => {
 const {networkingDns}=require('./mock/scenarios/networking-dns.cjs');
 const routeId='assigned-vps-transaction-page';
 const values={'transaction_chain[limit]':'25','_meta[includes]':'user','transaction_chain[class_name]':'Vps','transaction_chain[row_id]':'608'};
 const url='/v7.0/transaction_chains?'+new URLSearchParams(values);
 const incoming=(target=url,owner=2,body)=>request('GET',target,body,{authorization:`Bearer fixture-access-${owner}`});
 const make=()=>{const definition=networkingDns('networking');return {definition,scenario:new Scenario('0307-page',withSession(definition))};};
 const reject=async(s,req)=>{const counts=structuredClone(s.result().counts),state=structuredClone(s.state);assert.equal((await s.dispatch(req)).status,599);assert.deepEqual(s.result().counts,counts);assert.deepEqual(s.state,state);};
 const ready=async()=>{
  const context=make(),s=context.scenario,n=context.definition.fixtures.networking;
  const ids=['release_reason','release_assigned','release_exempt','release_other_owner'].map(key=>n.ipAddresses[key].id);
  const call=async(method,path,body,owner=1)=>{const reply=await s.dispatch(request(method,path,body,{authorization:`Bearer fixture-access-${owner}`}));assert.equal(reply.status,200);return reply;};
  await call('GET','/v7.0/ip_release_campaigns/candidates');
  await call('POST','/v7.0/ip_release_campaigns',{ip_release_campaign:{deadline:'2099-01-01T12:00:00+00:00',allow_keep:true,addresses:ids}});
  for(const fields of [{addresses:ids,remove:false,reason:' '},{addresses:ids,remove:false,reason:'Batch reservation <script>window.unexpected = true</script>'},{addresses:ids,remove:true}])await call('POST','/v7.0/ip_release_campaigns/1501/exempt',{ip_release_campaign:fields});
  await call('POST','/v7.0/ip_release_campaigns/1501/notify',{ip_release_campaign:{event:'requested'}});
  await call('POST','/v7.0/ip_release_campaigns/1501/exempt',{ip_release_campaign:{addresses:ids.slice(2),remove:false,reason:'Approved reservation'}});
  await call('POST','/v7.0/ip_release_requests/1502/keep',{ip_release_request:{addresses:[ids[0]],reason:'Migration <script>window.unexpected = true</script>'}},2);
  await call('POST',`/v7.0/ip_addresses/${ids[1]}/assign`,{ip_address:{network_interface:n.vps.ip_release.networkInterfaceId}},2);
  assert.equal(s.result().counts['assign-release-ip'],1);return context;
 };
 const early=make();await reject(early.scenario,incoming());assert.equal(early.scenario.result().counts[routeId],0);
 const variants=[];
 for(const key of Object.keys(values)){const query={...values};delete query[key];variants.push(incoming('/v7.0/transaction_chains?'+new URLSearchParams(query)));}
 for(const [key,value]of [['transaction_chain[limit]','26'],['_meta[includes]','user,node'],['transaction_chain[class_name]','VPS'],['transaction_chain[row_id]','609'],['transaction_chain[from_id]','0'],['_meta[count]','true'],['extra','1']])variants.push(incoming('/v7.0/transaction_chains?'+new URLSearchParams({...values,[key]:value})));
 variants.push(incoming(url+'&'+new URLSearchParams({'transaction_chain[row_id]':'608'})),incoming(url,1),incoming(url,3),request('GET',url),
  request('GET',url,undefined,{authorization:'Bearer unknown'}),request('GET',url,undefined,{'x-haveapi-oauth2-token':'fixture-access-2'}),incoming(url,2,{}),incoming(url,2,null),
  incoming('/v7.0/transaction_chains/608?'+new URLSearchParams(values)),request('POST',url,{}, {authorization:'Bearer fixture-access-2'}));
 for(const req of variants){const {scenario}=await ready();await reject(scenario,req);assert.equal(scenario.result().counts[routeId],0);}
 const {definition,scenario}=await ready(),state=structuredClone(scenario.state),route=scenario.routes.find(r=>r.id===routeId);
 assert.deepEqual(route.query,values);assert.equal(route.min,0);assert.equal(route.max,122);assert.deepEqual(route.after,['assign-release-ip']);
 assert.equal(scenario.result().missing.some(r=>r.id===routeId),false);
 const sidebarBefore=scenario.result().counts['session.sidebar'];
 const sidebar=await scenario.dispatch(incoming('/v7.0/transaction_chains?'+new URLSearchParams({'transaction_chain[limit]':'10'})));
 assert.equal(sidebar.status,200);assert.deepEqual(sidebar.json.response.transaction_chains,[]);assert.equal(scenario.result().counts[routeId],0);
 assert.equal(scenario.result().counts['session.sidebar'],sidebarBefore+1);
 const sidebarRoute=scenario.routes.find(r=>r.id==='session.sidebar');assert.equal(sidebarRoute.min,0);assert.equal(sidebarRoute.max,400);assert.deepEqual(sidebarRoute.query,{'transaction_chain[limit]':'10'});
 for(let n=0;n<122;n++){
  const reply=await scenario.dispatch(incoming());assert.equal(reply.status,200);assert.deepEqual(reply.json.response.transaction_chains,[]);assert.equal(reply.json.response._meta.total_count,0);
 }
 assert.equal(route.count,122);assert.equal(scenario.result().rejected,0);assert.deepEqual(scenario.state,state);
 await reject(scenario,incoming());assert.equal(route.count,122);assert.ok(scenario.result().rejectionDetails.at(-1).candidates.some(r=>r.id===routeId&&r.category==='maximum'));
 for(const id of ['disable-keep','reminder','release','attempts','notices'])assert.ok(scenario.result().missing.some(r=>r.id===id&&r.min===1));
 assert.deepEqual(scenario.state,state);assert.deepEqual(definition.state.mutations,['campaign-create','exempt-blank-error','exempt-all','remove-exemptions','initial-notices','scoped-exemptions','user-keep','assign-release-ip']);
 const dns=networkingDns('dns');assert.equal(dns.routes.some(r=>r.id===routeId),false);
 const dnsScenario=new Scenario('0307-dns-isolation',withSession(dns));await reject(dnsScenario,incoming());
});

test('0308 admin free host rows retain the captured association and exact finite contracts', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const { readCapture } = require('./mock/metadata.cjs');
  const { mergeActions, sharedActions } = require('./mock/session.cjs');
  const fresh = () => new Scenario('0308-admin-host', adminCluster());
  const createBody = { ip_address: { addr: '198.51.53.10/32', network: 53 } };
  const ipQuery = { 'ip_address[limit]': '20', 'ip_address[from_id]': '0', 'ip_address[usable_for]': 'vps', 'ip_address[network]': '53', 'ip_address[version]': '4', '_meta[includes]': 'user,vps,network' };
  const hostQuery = { 'host_ip_address[limit]': '20', 'host_ip_address[from_id]': '0', 'host_ip_address[usable_for]': 'vps', 'host_ip_address[network]': '53', 'host_ip_address[assigned]': 'false', 'host_ip_address[version]': '4', '_meta[includes]': 'ip_address__user,ip_address__network_interface__vps,ip_address__network' };
  const send = (s, method, pathname, body, query = {}, role = 'fixture-access-1') => s.dispatch(request(method,
    `http://api.vpsadmin.test${pathname}${Object.keys(query).length ? `?${new URLSearchParams(query)}` : ''}`, body,
    role === null ? {} : { authorization: `Bearer ${role}` }));
  const reject = async (s, method, pathname, body, query, role) => {
    const state = structuredClone(s.state), counts = { ...s.result().counts }, rejected = s.result().rejected;
    assert.equal((await send(s, method, pathname, body, query, role)).status, 599);
    assert.deepEqual(s.state, state);
    assert.deepEqual(s.result().counts, counts);
    assert.equal(s.result().rejected, rejected + 1);
  };
  const definition = adminCluster();
  assert.deepEqual(definition.session.actionsByRole.admin.ip_address, ['index', 'show', 'create']);
  assert.equal(definition.routes.some((r) => r.method === 'GET' && r.path === '/v7.0/ip_addresses/91'), false);
  for (const language of ['en', 'cs']) {
    const selected = metadata({ role: 'admin', language, actions: mergeActions(sharedActions, definition.session.actionsByRole.admin) });
    assert.deepEqual(selected.response.resources.ip_address.actions.show, readCapture(`admin.${language}.json`).response.resources.ip_address.actions.show);
  }
  for (const [body, role] of [
    [{ ip_address: { network: 53 } }, 'fixture-access-1'],
    [{ ip_address: { addr: '198.51.53.11/32', network: 53 } }, 'fixture-access-1'],
    [{ ip_address: { addr: '198.51.53.10/32', network: 52 } }, 'fixture-access-1'],
    [{ ip_address: { ...createBody.ip_address, extra: true } }, 'fixture-access-1'],
    [{ other: createBody.ip_address }, 'fixture-access-1'],
    [createBody, 'fixture-access-2'], [createBody, null],
  ]) await reject(fresh(), 'POST', '/v7.0/ip_addresses', body, {}, role);

  const s = fresh();
  assert.equal((await send(s, 'POST', '/v7.0/ip_addresses', createBody)).status, 200);
  const createdState = structuredClone(s.state);
  const ipReply = await send(s, 'GET', '/v7.0/ip_addresses', undefined, ipQuery);
  const hostReply = await send(s, 'GET', '/v7.0/host_ip_addresses', undefined, hostQuery);
  assert.equal(ipReply.status, 200); assert.equal(hostReply.status, 200);
  assert.deepEqual(s.state, createdState);
  assert.equal(ipReply.json.response.ip_addresses.length, 1);
  assert.equal(hostReply.json.response.host_ip_addresses.length, 1);
  const ip = ipReply.json.response.ip_addresses[0], host = hostReply.json.response.host_ip_addresses[0];
  assert.equal(ip.id, 91); assert.deepEqual(ip._meta, { resolved: true, path_params: [91] });
  assert.equal(ip.addr, '198.51.53.10'); assert.equal(ip.prefix, 32);
  assert.equal(ip.network_interface, null); assert.equal(ip.user, null);
  assert.equal(ip.network.id, 53); assert.equal(ip.network.address, '198.51.53.0'); assert.equal(ip.network.prefix, 24);
  assert.deepEqual(ip.network._meta, { resolved: true, path_params: [53] });
  assert.equal(host.id, 92); assert.deepEqual(host._meta, { resolved: true, path_params: [92] });
  assert.deepEqual(host.ip_address, ip); assert.equal(host.ip_addr, ip.addr); assert.equal(host.addr, ip.addr);
  assert.equal(host.reverse_record_value, ''); assert.equal(typeof host.reverse_record_value, 'string');
  assert.equal(host.assigned, false); assert.equal(typeof host.assigned, 'boolean');
  assert.equal(host.user, null); assert.equal(host.vps, null);
  assert.equal(s.result().counts['ip.create'], 1); assert.equal(s.result().counts['cluster.ips'], 1);
  assert.equal(s.result().counts['cluster.host-ips'], 1); assert.equal(s.result().rejected, 0);
  assert.deepEqual(s.requests.map((r) => r.id), ['ip.create', 'cluster.ips', 'cluster.host-ips']);
  for (const [id, min, max] of [['ip.create', 1, 1], ['cluster.ips', 1, 100], ['cluster.host-ips', 1, 100]]) {
    const r = s.routes.find((route) => route.id === id); assert.equal(r.min, min); assert.equal(r.max, max);
  }
  await reject(s, 'POST', '/v7.0/ip_addresses', createBody, {});
  for (const [pathname, query] of [
    ['/v7.0/ip_addresses', { ...ipQuery, extra: '1' }],
    ['/v7.0/ip_addresses', { ...ipQuery, 'ip_address[network]': '52' }],
    ['/v7.0/host_ip_addresses', { ...hostQuery, extra: '1' }],
    ['/v7.0/host_ip_addresses', { ...hostQuery, 'host_ip_address[network]': '52' }],
    ['/v7.0/host_ip_addresses', { ...hostQuery, 'host_ip_address[assigned]': 'true' }],
    ['/v7.0/host_ip_addresses', { ...hostQuery, '_meta[includes]': 'ip_address' }],
  ]) await reject(s, 'GET', pathname, undefined, query);
});

test('0317 admin template usage is an exact two-read contract with real captured metadata', async () => {
  const { adminCluster } = require('./mock/scenarios/admin-cluster.cjs');
  const { readCapture } = require('./mock/metadata.cjs');
  const { mergeActions, sharedActions } = require('./mock/session.cjs');
  const definition = adminCluster(), usage = definition.routes.find((r) => r.id === 'template.usage');
  const query = { 'vps[os_template]': '31', 'vps[limit]': '0', '_meta[count]': 'true' };
  const url = `http://api.vpsadmin.test/v7.0/vpses?${new URLSearchParams(query)}`;
  const fresh = () => new Scenario('0317-admin-templates', adminCluster());
  const list = (s) => s.dispatch(request('GET', 'http://api.vpsadmin.test/v7.0/os_templates', undefined, { authorization: 'Bearer fixture-access-1' }));
  const count = (s, target = url, body, role = 'fixture-access-1') => s.dispatch(request('GET', target, body, role === null ? {} : { authorization: `Bearer ${role}` }));
  const reject = async (s, target, body, role) => {
    const state = structuredClone(s.state), counts = { ...s.result().counts }, rejected = s.result().rejected;
    assert.equal((await count(s, target, body, role)).status, 599);
    assert.deepEqual(s.state, state); assert.deepEqual(s.result().counts, counts);
    assert.equal(s.result().rejected, rejected + 1);
  };
  assert.deepEqual(definition.session.actionsByRole.admin.vps, ['index']);
  assert.equal(usage.min, 2); assert.equal(usage.max, 2); assert.deepEqual(usage.after, ['cluster.templates']);
  assert.deepEqual(usage.query, query); assert.deepEqual(usage.headers, { authorization: 'Bearer fixture-access-1' });
  assert.equal(definition.routes.filter((r) => r.path === '/v7.0/vpses').length, 1);
  assert.equal(definition.routes.some((r) => typeof r.path === 'string' && r.path.startsWith('/v7.0/vpses/')), false);
  for (const language of ['en', 'cs']) {
    const selected = metadata({ role: 'admin', language, actions: mergeActions(sharedActions, definition.session.actionsByRole.admin) });
    assert.deepEqual(selected.response.resources.vps.actions, { index: readCapture(`admin.${language}.json`).response.resources.vps.actions.index });
    const member = metadata({ role: 'user', language, actions: mergeActions(sharedActions, definition.session.actionsByRole.user) });
    assert.equal(member.response.resources.vps, undefined);
    const anonymous = metadata({ role: 'anonymous', language, actions: { system_config: ['index'], user: ['current'], language: ['index', 'show'] } });
    assert.equal(anonymous.response.resources.vps, undefined);
  }
  await reject(fresh(), url);
  for (const [q, body, role] of [
    [{ 'vps[limit]': '0', '_meta[count]': 'true' }],
    [{ ...query, extra: '1' }], [{ ...query, 'vps[os_template]': '32' }],
    [{ ...query, 'vps[limit]': '1' }], [{ ...query, '_meta[count]': 'false' }],
    [query, {}, 'fixture-access-1'], [query, null, 'fixture-access-1'],
    [query, undefined, 'fixture-access-2'], [query, undefined, null],
  ]) {
    const s = fresh(); assert.equal((await list(s)).status, 200);
    await reject(s, `http://api.vpsadmin.test/v7.0/vpses?${new URLSearchParams(q)}`, body, role);
  }
  for (const key of Object.keys(query)) {
    const s = fresh(); await list(s);
    await reject(s, `${url}&${encodeURIComponent(key)}=${encodeURIComponent(query[key])}`);
  }
  const s = fresh(), state = structuredClone(s.state);
  const first = await list(s); assert.equal(first.status, 200);
  const template = first.json.response.os_templates[0];
  assert.equal(template.id, 31); assert.equal(template.name, 'fixture-cluster-debian-13-x86_64');
  assert.equal(template.label, 'Fixture Linux'); assert.equal(template.os_family.id, 32);
  assert.deepEqual(template._meta, { resolved: true, path_params: [31] });
  const read = await count(s); assert.equal(read.status, 200);
  assert.deepEqual(read.json.response.vpses, []); assert.equal(read.json.response._meta.total_count, 1);
  assert.equal(typeof read.json.response._meta.total_count, 'number'); assert.deepEqual(s.state, state);
  const update = { os_template: { os_family: 32, label: template.label, info: template.info, enabled: true, supported: true,
    order: 1, hypervisor_type: template.hypervisor_type, cgroup_version: template.cgroup_version, manage_hostname: true,
    manage_dns_resolver: true, enable_script: true, enable_cloud_init: true, vendor: template.vendor, variant: template.variant,
    arch: template.arch, distribution: template.distribution, version: template.version, config: template.config } };
  assert.equal((await s.dispatch(request('PUT', 'http://api.vpsadmin.test/v7.0/os_templates/31', update, { authorization: 'Bearer fixture-access-1' }))).status, 200);
  const second = await list(s); assert.deepEqual(second.json.response.os_templates, first.json.response.os_templates);
  assert.equal((await count(s)).status, 200); assert.deepEqual(s.state, state);
  assert.equal(s.result().counts['cluster.templates'], 2); assert.equal(s.result().counts['template.usage'], 2);
  assert.equal(s.result().counts['template.edit'], 1); assert.equal(s.result().rejected, 0);
  assert.deepEqual(s.requests.map((r) => r.id), ['cluster.templates', 'template.usage', 'template.edit', 'cluster.templates', 'template.usage']);
  assert.equal(s.result().missing.some((r) => r.id === 'template.usage'), false);
  assert.ok(s.result().missing.length > 0);
  await reject(s, url);
});

test('0318 user-core navigation requires console document and token but permits zero passive feeds', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { consoleRoutes } = require('./mock/console.cjs');
  const { vpsUserCore } = require('./mock/scenarios/vps-user-core.cjs');
  const { vpsUserOps } = require('./mock/scenarios/vps-user-ops.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-0318-console-'));
  const prior = process.env.VPSADMIN_CONSOLE_FIXTURE_DIR;
  fs.writeFileSync(path.join(directory, 'console.html'), '<div>__FIXTURE_VPS_ID__ __FIXTURE_SESSION__</div>');
  process.env.VPSADMIN_CONSOLE_FIXTURE_DIR = directory;
  const make = () => new Scenario('0318-user-core', withSession(vpsUserCore()));
  const accept = async (scenario, req, id) => {
    const reply = await scenario.dispatch(req);
    assert.equal(reply.status, 200);
    assert.equal(scenario.requests.at(-1).id, id);
    return reply;
  };
  const page = () => request('GET', '/console/402?session=fixture-console-402&parent_origin=http%3A%2F%2Fwebui.vpsadmin.test');
  const feed = (fields = {}) => ({ method: 'POST', url: '/console/feed/402',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    rawBody: new URLSearchParams({ width: '80', height: '24', keys: '', session: 'fixture-console-402', ...fields }).toString() });
  const reject = async (scenario, req) => {
    const counts = structuredClone(scenario.result().counts), state = structuredClone(scenario.state), rejected = scenario.result().rejected;
    assert.equal((await scenario.dispatch(req)).status, 599);
    assert.deepEqual(scenario.result().counts, counts);
    assert.deepEqual(scenario.state, state);
    assert.equal(scenario.result().rejected, rejected + 1);
  };
  const ready = async () => {
    const scenario = make();
    const base = { os_template: 31, cpu: 1, memory: 1024, swap: 0, diskspace: 10240,
      ipv4: 0, ipv4_private: 0, ipv6: 0, location: 12, user_namespace_map: 111 };
    const headers = { authorization: 'Bearer fixture-access-2' };
    await accept(scenario, request('POST', '/v7.0/vpses', { vps: { ...base,
      hostname: 'webui-saved-focused0318', vps_user_data: 202 } }, headers), 'create-401');
    await accept(scenario, request('POST', '/v7.0/vpses', { vps: { ...base,
      hostname: 'webui-custom-focused0318', user_data_format: 'script',
      user_data_content: "#!/bin/sh\r\nprintf 'webui custom create\\n' > /root/webui-custom-create.txt\r\n" } }, headers), 'create-402');
    await accept(scenario, request('GET', '/v7.0/vpses/402?'+new URLSearchParams({ '_meta[includes]': 'node__location' }), undefined, headers), 'vps.show-402');
    const token = await accept(scenario, request('POST', '/v7.0/vpses/402/console_token', {}, headers), 'console.token');
    assert.equal(token.json.response.console_token.token, 'fixture-console-402');
    assert.ok(scenario.result().missing.some((route) => route.id === 'console.402.page' && route.min === 1));
    assert.equal(scenario.result().missing.some((route) => route.id === 'console.token'), false);
    assert.equal(scenario.result().counts['console.402.feed'], 0);
    const state = structuredClone(scenario.state);
    const document = await accept(scenario, page(), 'console.402.page');
    assert.equal(document.body, '<div>402 fixture-console-402</div>');
    assert.deepEqual(scenario.state, state);
    assert.deepEqual(scenario.state.created, [401, 402]);
    assert.deepEqual(scenario.state.mutations, ['create-401', 'create-402', 'console.token']);
    assert.equal(scenario.result().rejected, 0);
    return scenario;
  };
  try {
    const definition = vpsUserCore();
    const contract = (routes) => routes.map((route) => Object.fromEntries(Object.entries(route)
      .map(([key, value]) => [key, typeof value === 'function' ? value.toString() : value])));
    const actual = contract(definition.routes.filter((route) => route.id.startsWith('console.402.')));
    const expected = contract(consoleRoutes({ vpsId: 402, required: true }));
    assert.equal(actual.find((route) => route.id === 'console.402.feed').min, 0);
    assert.deepEqual(actual.map((route) => route.id === 'console.402.feed' ? { ...route, min: 1 } : route), expected);
    const fresh = make();
    assert.ok(fresh.result().missing.some((route) => route.id === 'console.402.page' && route.min === 1));
    assert.ok(fresh.result().missing.some((route) => route.id === 'console.token' && route.min === 1));
    assert.equal(fresh.result().missing.some((route) => route.id === 'console.402.feed'), false);
    assert.equal(fresh.routes.find((route) => route.id === 'console.402.page').max, 40);
    assert.equal(fresh.routes.find((route) => route.id === 'console.token').max, 1);
    assert.equal(fresh.routes.find((route) => route.id === 'console.402.feed').max, 1200);
    for (const route of fresh.routes.filter((route) => route.id.startsWith('console.402.input-'))) {
      assert.equal(route.min, 0); assert.equal(route.max, 0);
    }
    for (const route of fresh.routes.filter((route) => route.id.startsWith('console.402.asset.'))) {
      assert.equal(route.min, 0); assert.equal(route.max, 80);
    }
    const scenario = await ready(), state = structuredClone(scenario.state), missing = structuredClone(scenario.result().missing);
    assert.equal(scenario.result().counts['console.token'], 1);
    assert.equal(scenario.result().counts['console.402.page'], 1);
    assert.equal(scenario.result().counts['console.402.feed'], 0);
    assert.equal(missing.some((route) => route.id === 'console.token' || route.id.startsWith('console.402.')), false);
    assert.ok(missing.some((route) => route.id === 'create-403' && route.min === 1));
    assert.equal(scenario.result().ok, false, 'unrelated missing obligations remain visible');
    for (const keys of ['', '\n']) {
      const reply = await accept(scenario, feed({ keys }), 'console.402.feed');
      assert.deepEqual(reply.json, { session: true, data: Buffer.from('fixture login: ').toString('base64') });
    }
    assert.equal(scenario.result().counts['console.402.feed'], 2);
    assert.equal(scenario.result().rejected, 0);
    assert.deepEqual(scenario.result().missing, missing);
    assert.deepEqual(scenario.state, state);
    const invalid = await ready();
    for (const req of [feed({ session: 'other-session' }), feed({ keys: 'root\n' }), feed({ keys: 'arbitrary' }),
      feed({ width: '-1' }), feed({ height: '24px' }), feed({ extra: '1' }),
      { ...feed(), rawBody: new URLSearchParams({ width: '80', height: '24', keys: '' }).toString() },
      { ...feed(), rawBody: feed().rawBody + '&session=fixture-console-402' },
      { ...feed(), rawBody: feed().rawBody + '&keys=' },
      { ...feed(), url: '/console/feed/402?extra=1' }, { ...feed(), url: '/console/feed/403' },
      { ...feed(), method: 'GET' },
      request('POST', '/console/feed/402', { width: 80, height: '24', keys: '', session: 'fixture-console-402' })]) {
      await reject(invalid, req);
    }
    const exhausted = await ready(), exhaustedState = structuredClone(exhausted.state);
    for (let index = 0; index < 1200; index += 1) {
      const reply = await accept(exhausted, feed(), 'console.402.feed');
      assert.deepEqual(reply.json, { session: true, data: Buffer.from('fixture login: ').toString('base64') });
    }
    assert.equal(exhausted.result().counts['console.402.feed'], 1200);
    assert.equal(exhausted.result().rejected, 0);
    assert.deepEqual(exhausted.state, exhaustedState);
    await reject(exhausted, feed());
    assert.ok(exhausted.result().rejectionDetails.at(-1).candidates.some((route) => route.id === 'console.402.feed' && route.category === 'maximum'));
    assert.equal(exhausted.result().counts['console.402.feed'], 1200);
    const ops = new Scenario('0318-user-ops-isolation', withSession(vpsUserOps()));
    for (const id of ['console.405.page', 'console.405.feed', 'console.405.input-0', 'console.405.input-1', 'console.405.input-2']) {
      const route = ops.routes.find((row) => row.id === id);
      assert.equal(route.min, 1);
      assert.ok(ops.result().missing.some((row) => row.id === id && row.min === 1));
    }
    assert.equal(ops.routes.find((route) => route.id === 'console.405.feed').max, 1200);
    for (const route of ops.routes.filter((route) => route.id.startsWith('console.405.input-'))) assert.equal(route.max, 1);
  } finally {
    if (prior === undefined) delete process.env.VPSADMIN_CONSOLE_FIXTURE_DIR;
    else process.env.VPSADMIN_CONSOLE_FIXTURE_DIR = prior;
    fs.rmSync(directory, { recursive: true });
  }
});
