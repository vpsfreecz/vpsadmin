const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Readable } = require('node:stream');
const { Scenario, createFixtureServer, parseBody, verificationSummary } = require('./mock-api.cjs');

const request = (method, url, body) => ({
  method, url, rawBody: body === undefined ? '' : JSON.stringify(body),
  headers: { 'content-type': 'application/json', 'x-haveapi-auth-token': 'fixture-user' },
});

test('strict requests verify nested payload, query, identity, ordering and exactly once', async () => {
  const scenario = new Scenario('edit', {
    state: { name: 'before' },
    routes: [
      { id: 'read', method: 'GET', path: '/v7.0/users/2', query: { '_meta[count]': 'true' }, response: { json: { status: true } } },
      { id: 'edit', method: 'PUT', path: '/v7.0/users/2', after: ['read'], body: { user: { full_name: 'after' } }, headers: { 'x-haveapi-auth-token': 'fixture-user' }, response: (_, state) => { state.name = 'after'; return { json: { status: true } }; } },
    ],
  });
  assert.equal((await scenario.dispatch(request('GET', '/v7.0/users/2?_meta[count]=true'))).status, 200);
  assert.equal((await scenario.dispatch(request('PUT', '/v7.0/users/2', { user: { full_name: 'after' } }))).status, 200);
  assert.equal(scenario.state.name, 'after');
  assert.equal(scenario.result().ok, true);
  assert.equal((await scenario.dispatch(request('PUT', '/v7.0/users/2', { user: { full_name: 'after' } }))).status, 599);
  assert.match(scenario.result().failures.join('\n'), /exceeded maximum/);
});

test('unknown, malformed and mismatching calls survive a friendly PHP error response', async () => {
  for (const [incoming, category] of [[request('DELETE', '/v7.0/users/2'), 'route'], [request('GET', '/v7.0/users/2?user=foreign'), 'candidates'], [{ ...request('GET', '/v7.0/users/2'), rawBody: '{broken' }, 'parse']]) {
    const scenario = new Scenario('negative', { routes: [{ id: 'read', method: 'GET', path: '/v7.0/users/2', response: { json: { status: false } } }] });
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    assert.equal(scenario.result().ok, false);
    assert.ok(scenario.result().failures.length >= 2);
    assert.equal(scenario.result().rejectionDetails.length, 1);
    assert.equal(scenario.result().rejectionDetails[0].category, category);
  }
});

test('a missing required mutation or a mutation before its prerequisite fails', async () => {
  const scenario = new Scenario('order', { routes: [
    { id: 'preview', method: 'GET', path: '/preview', response: { json: {} } },
    { id: 'confirm', method: 'POST', path: '/confirm', after: ['preview'], response: { json: {} } },
  ] });
  assert.equal(scenario.result().ok, false);
  assert.deepEqual(scenario.result().missing, [
    { id: 'preview', min: 1, max: 1, count: 0 },
    { id: 'confirm', min: 1, max: 1, count: 0 },
  ]);
  assert.equal(scenario.result().rejected, 0);
  assert.equal((await scenario.dispatch(request('POST', '/confirm'))).status, 599);
  assert.equal(scenario.result().rejected, 1);
  assert.match(scenario.result().failures.join('\n'), /requires preview/);
});

test('explicit finite polling and zero-mutation negative scenarios stay strict', async () => {
  const scenario = new Scenario('poll', { routes: [{ id: 'poll', method: 'GET', path: '/status', min: 1, max: 2, response: { json: { finished: true } } }] });
  await scenario.dispatch(request('GET', '/status'));
  await scenario.dispatch(request('GET', '/status'));
  assert.equal(scenario.result().ok, true);
  await scenario.dispatch(request('POST', '/status'));
  assert.equal(scenario.result().ok, false);
});

test('browser preflight allows only declared routes, origin and header names', () => {
  const scenario = new Scenario('cors', { routes: [{ id: 'edit', method: 'PUT', path: '/v7.0/users/2', min: 0, response: { json: {} } }] });
  const request = { url: '/v7.0/users/2', headers: { origin: 'http://webui.vpsadmin.test', 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type,x-haveapi-oauth2-token' } };
  assert.equal(scenario.preflight(request).status, 204);
  assert.equal(scenario.result().preflights, 1);
  assert.equal(scenario.preflight({ ...request, url: '/unknown' }).status, 599);
  assert.equal(scenario.preflight({ ...request, headers: { ...request.headers, origin: 'http://foreign.test' } }).status, 599);
  assert.equal(scenario.result().ok, false);
  assert.equal(scenario.result().rejected, 2);
});

test('visible verification bounds missing obligations without truncating or exposing raw evidence', async () => {
  const secret = 'private-raw-secret-sentinel';
  const scenario = new Scenario(secret, { state: { token: secret }, routes: Array.from({ length: 13 }, (_, i) => ({
    id: `read.${i}`, method: 'GET', path: `/read/${i}`, response: { json: {} },
  })) });
  await scenario.dispatch(request('POST', `/${secret}`, { token: secret }));
  const result = scenario.result();
  assert.equal(result.ok, false);
  assert.equal(result.missing.length, 13);
  assert.equal(result.failures.length, 14);
  const diagnostic = verificationSummary({ ...result, unknown: secret });
  assert.equal(diagnostic.missing.length, 10);
  assert.equal(diagnostic.omittedMissing, 3);
  assert.equal(diagnostic.rejected, 1);
  assert.deepEqual(diagnostic.rejectionDetails, [{
    ordinal: 1, stage: 'dispatch', category: 'route', method: 'POST', candidates: [], omittedCandidates: 0,
  }]);
  assert.deepEqual(diagnostic.missing[0], { id: 'read.0', min: 1, max: 1, count: 0 });
  assert.equal(JSON.stringify(diagnostic).includes(secret), false);
  assert.deepEqual(verificationSummary({ missing: [{ id: `/${secret}`, min: 1, max: 1, count: 0 }], rejected: secret }), {
    missing: [], omittedMissing: 1,
  });
});

test('form bodies retain repeated values and JSON is decoded independently', () => {
  assert.deepEqual(parseBody('count%5B%5D=1&count%5B%5D=2&confirm=1', 'application/x-www-form-urlencoded; charset=utf-8'), { 'count[]': ['1', '2'], confirm: '1' });
  assert.deepEqual(parseBody('{"user":{"enabled":false}}', 'application/json'), { user: { enabled: false } });
});

function controlRequest(server, method, url, body, token, { bodyStream, responseFailure, headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = bodyStream || Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, headers: { 'content-type': 'application/json', 'x-fixture-control': token, ...headers } });
    const response = {
      writeHead(status) {
        if (responseFailure) { const error = responseFailure; responseFailure = null; throw error; }
        this.status = status;
      },
      end(bytes) { resolve({ status: this.status, json: JSON.parse(bytes) }); },
    };
    server.emit('request', req, response);
  });
}

test('private control cannot reset an unverified failure or overlap active scenarios', async () => {
  const token = 'only-the-controller-knows-this-token';
  const server = createFixtureServer({
    controlToken: token,
    scenarios: { read: () => ({ routes: [{ id: 'read', method: 'GET', path: '/read', response: { json: {} } }] }) },
  });
  const call = (method, url, body) => controlRequest(server, method, url, body, token);
  assert.equal((await controlRequest(server, 'POST', '/__fixture/begin', { scenario: 'read' }, 'wrong')).status, 403);
  assert.equal((await call('POST', '/__fixture/begin', { scenario: 'read' })).status, 200);
  assert.equal((await call('POST', '/__fixture/begin', { scenario: 'read' })).status, 409);
  assert.equal((await call('DELETE', '/private-raw-secret-sentinel')).status, 599);
  assert.equal((await call('POST', '/__fixture/reset')).status, 409);
  const written = [];
  const write = process.stdout.write;
  let result;
  process.stdout.write = function (bytes, ...args) {
    if (typeof bytes === 'string' && bytes.startsWith('{"fixtureResult":')) {
      written.push(bytes);
      return true;
    }
    return write.call(this, bytes, ...args);
  };
  try { result = await call('POST', '/__fixture/verify'); } finally { process.stdout.write = write; }
  assert.equal(result.status, 409);
  assert.equal(result.json.ok, false);
  assert.ok(result.json.failures.some((failure) => failure.includes('Unexpected DELETE')));
  assert.ok(result.json.failures.some((failure) => failure.includes('read: expected')));
  assert.equal(result.json.rejected, 1);
  assert.deepEqual(JSON.parse(written.join('')).fixtureResult, {
    ok: false, missing: [{ id: 'read', min: 1, max: 1, count: 0 }], omittedMissing: 0, rejected: 1,
    rejectionDetails: [{ ordinal: 1, stage: 'dispatch', category: 'route', method: 'DELETE', candidates: [], omittedCandidates: 0 }], omittedRejections: 0,
  });
  assert.equal(written.join('').includes('private-raw-secret-sentinel'), false);
  assert.equal((await call('POST', '/__fixture/reset')).status, 200);
  assert.equal((await call('POST', '/__fixture/begin', { scenario: 'read' })).status, 200);
});

test('candidate provenance identifies only the first failing check without changing counts or order', async () => {
  let stateChecks = 0;
  for (const [category, route, incoming] of [
    ['query', { query: { expected: '1' } }, request('POST', '/edit?unexpected=private-raw-secret-sentinel')],
    ['body', { body: { expected: true } }, request('POST', '/edit', { token: 'private-raw-secret-sentinel' })],
    ['headers', { headers: { authorization: 'expected' } }, { ...request('POST', '/edit'), headers: { authorization: 'private-raw-secret-sentinel' } }],
    ['state', { match: () => { stateChecks += 1; throw new Error('private-raw-secret-sentinel'); } }, request('POST', '/edit')],
    ['maximum', { min: 0, max: 0 }, request('POST', '/edit')],
    ['order', { after: ['preview'] }, request('POST', '/edit')],
  ]) {
    const scenario = new Scenario('checks', { routes: [
      { id: 'preview', method: 'GET', path: '/preview', response: { json: {} } },
      { id: 'edit', method: 'POST', path: '/edit', response: { json: {} }, ...route },
    ] });
    assert.equal((await scenario.dispatch(incoming)).status, 599);
    const result = scenario.result();
    assert.equal(result.rejected, 1);
    assert.deepEqual(result.rejectionDetails, [{ ordinal: 1, stage: 'dispatch', category: 'candidates', method: 'POST', pathname: '/edit', candidates: [
      { id: 'edit', category, min: route.min ?? 1, max: route.max ?? 1, count: 0 },
    ] }]);
    assert.deepEqual(result.counts, { preview: 0, edit: 0 });
    assert.equal(JSON.stringify(verificationSummary(result)).includes('private-raw-secret-sentinel'), false);
  }
  assert.equal(stateChecks, 1);
});

test('a later accepted dispatch or preflight candidate creates no rejection and runs predicates once', async () => {
  for (const preflight of [false, true]) {
    const calls = [];
    const scenario = new Scenario('alternatives', { routes: ['first', 'second'].map((id) => ({
      id, method: 'GET', path: '/read', min: 0,
      query: () => { calls.push(id); return id === 'second'; }, response: { json: {} },
    })) });
    const response = preflight ? scenario.preflight({ url: '/read', headers: {
      origin: 'http://webui.vpsadmin.test', 'access-control-request-method': 'GET',
    } }) : await scenario.dispatch(request('GET', '/read'));
    assert.equal(response.status, preflight ? 204 : 200);
    assert.deepEqual(calls, ['first', 'second']);
    assert.equal(scenario.result().ok, true);
    assert.deepEqual(scenario.result().rejectionDetails, []);
    assert.deepEqual(scenario.result().counts, { first: 0, second: preflight ? 0 : 1 });
  }
});

test('response failure keeps its selected route count and state changes', async () => {
  const scenario = new Scenario('response', { state: {}, routes: [{
    id: 'edit', method: 'POST', path: '/edit', response: (_, state) => { state.changed = true; throw new Error('private-raw-secret-sentinel'); },
  }] });
  assert.equal((await scenario.dispatch(request('POST', '/edit'))).status, 599);
  const result = scenario.result();
  assert.equal(result.ok, false);
  assert.equal(result.counts.edit, 1);
  assert.equal(scenario.state.changed, true);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.rejectionDetails[0], { ordinal: 1, stage: 'dispatch', category: 'response', method: 'POST', pathname: '/edit', candidates: [
    { id: 'edit', category: 'response', min: 1, max: 1, count: 1 },
  ] });
  assert.ok(result.failures[0].includes('private-raw-secret-sentinel'));
  assert.equal(JSON.stringify(verificationSummary(result)).includes('private-raw-secret-sentinel'), false);
});

test('preflight provenance identifies origin, allowance, headers, route and query checks', () => {
  for (const category of ['origin', 'allowance', 'headers', 'route', 'query']) {
    let queryCalls = 0;
    const scenario = new Scenario('preflight', { routes: [{
      id: 'read', method: 'GET', path: '/read', min: 0,
      query: () => { queryCalls += 1; return category !== 'query'; }, response: { json: {} },
    }] });
    const headers = { origin: 'http://webui.vpsadmin.test', 'access-control-request-method': 'GET' };
    if (category === 'allowance') assert.equal(scenario.preflight({ url: '/read', headers }).status, 204);
    if (category === 'origin') headers.origin = 'private-raw-secret-sentinel';
    if (category === 'headers') headers['access-control-request-headers'] = 'private-raw-secret-sentinel';
    assert.equal(scenario.preflight({ url: category === 'route' ? '/private-raw-secret-sentinel' : '/read', headers }).status, 599);
    const result = scenario.result();
    assert.equal(result.rejected, 1);
    assert.deepEqual(result.rejectionDetails, [{ ordinal: 1, stage: 'preflight', category, method: 'OPTIONS', pathname: category === 'route' ? '/private-raw-secret-sentinel' : '/read', candidates: category === 'query' ? [
      { id: 'read', category: 'query', min: 0, max: 1, count: 0 },
    ] : [] }]);
    assert.equal(queryCalls, ['allowance', 'query'].includes(category) ? 1 : 0);
    assert.equal(JSON.stringify(verificationSummary(result)).includes('private-raw-secret-sentinel'), false);
  }
});

test('transport provenance preserves one detail per failure entry, including two failures for one request', async () => {
  const token = 'only-the-controller-knows-this-token';
  for (const category of ['url', 'read', 'dispatch', 'response']) {
    const server = createFixtureServer({ controlToken: token, scenarios: { sample: () => ({ routes: [{
      id: 'read', method: 'GET', path: '/read', response: () => { throw new Error('private-raw-secret-sentinel'); },
    }] }) } });
    await controlRequest(server, 'POST', '/__fixture/begin', { scenario: 'sample' }, token);
    const dispatch = Scenario.prototype.dispatch;
    if (category === 'dispatch') Scenario.prototype.dispatch = async () => { throw new Error('private-raw-secret-sentinel'); };
    try {
      const response = await controlRequest(server, category === 'url' ? 'private-raw-secret-sentinel' : 'GET', category === 'url' ? 'http://[' : '/read', undefined, token, {
        ...(category === 'read' ? { bodyStream: Readable.from((async function* () { throw new Error('private-raw-secret-sentinel'); })()) } : {}),
        ...(category === 'response' ? { responseFailure: new Error('private-raw-secret-sentinel') } : {}),
      });
      assert.equal(response.status, 500);
    } finally { Scenario.prototype.dispatch = dispatch; }
    const result = server.fixtureState();
    assert.equal(result.ok, false);
    assert.equal(result.rejectionDetails.length, result.rejected);
    assert.equal(result.rejectionDetails.length, category === 'response' ? 2 : 1);
    assert.deepEqual(result.rejectionDetails.map((row) => row.ordinal), category === 'response' ? [1, 2] : [1]);
    const detail = result.rejectionDetails.at(-1);
    assert.deepEqual(detail, { ordinal: result.rejected, stage: 'transport', category, method: category === 'url' ? 'OTHER' : 'GET', candidates: [],
      ...(category === 'url' ? {} : { pathname: '/read' }) });
    assert.equal(JSON.stringify(verificationSummary(result)).includes('private-raw-secret-sentinel'), false);
  }
});

test('rejection display bounds and invalid-field filtering preserve the complete private result', async () => {
  let predicates = 0;
  const secret = 'private-raw-secret-sentinel';
  const scenario = new Scenario(secret, { state: { token: secret }, routes: Array.from({ length: 13 }, (_, i) => ({
    id: `read.${i}`, method: 'GET', path: '/read', query: () => { predicates += 1; throw new Error(secret); }, response: { json: {} },
  })) });
  for (let i = 0; i < 13; i += 1) await scenario.dispatch(request('GET', `/read?token=${secret}`, { token: secret }));
  const result = scenario.result();
  assert.equal(predicates, 169);
  assert.equal(result.failures.length, 26);
  assert.equal(result.rejected, 13);
  assert.equal(result.rejectionDetails.length, 13);
  assert.equal(result.rejectionDetails.every((row, i) => row.ordinal === i + 1 && row.candidates.length === 13), true);
  const summary = verificationSummary(result);
  assert.equal(summary.rejectionDetails.length, 10);
  assert.equal(summary.omittedRejections, 3);
  assert.equal(summary.rejectionDetails.every((row) => row.candidates.length === 10 && row.omittedCandidates === 3), true);
  assert.equal(JSON.stringify(summary).includes(secret), false);
  const good = result.rejectionDetails[0];
  const candidate = good.candidates[0];
  const invalid = verificationSummary({ rejected: 6, rejectionDetails: [
    { ...good, ordinal: 0 }, { ...good, ordinal: Number.MAX_SAFE_INTEGER + 1 }, { ...good, stage: secret },
    { ...good, stage: ['dispatch'] }, { ...good, category: secret },
    { ...good, ordinal: 6, method: secret, unknown: secret, candidates: [
      { ...candidate, unknown: secret }, { ...candidate, id: `/${secret}` }, { ...candidate, id: 'a'.repeat(81) },
      { ...candidate, category: secret }, { ...candidate, count: -1 }, { ...candidate, max: Number.MAX_SAFE_INTEGER + 1 },
    ] },
  ] });
  assert.equal(invalid.omittedRejections, 5);
  assert.equal(invalid.rejectionDetails[0].method, 'OTHER');
  assert.deepEqual(invalid.rejectionDetails[0].candidates, [candidate]);
  assert.equal(invalid.rejectionDetails[0].omittedCandidates, 5);
  assert.equal(JSON.stringify(invalid).includes(secret), false);
  assert.deepEqual(verificationSummary({ rejected: 1, rejectionDetails: secret }), { missing: [], omittedMissing: 0, rejected: 1 });
});

test('actual controller and outer error carry safe rejection details and still reset', async () => {
  const fs = require('node:fs');
  const { MockController, teardownError } = require('./mock-controller.cjs');
  const token = 'only-the-controller-knows-this-token';
  const server = createFixtureServer({ controlToken: token, scenarios: { read: () => ({ routes: [{
    id: 'read', method: 'GET', path: '/read', response: { json: {} },
  }] }) } });
  await controlRequest(server, 'POST', '/__fixture/begin', { scenario: 'read' }, token);
  await controlRequest(server, 'POST', '/private-raw-secret-sentinel', { token: 'private-raw-secret-sentinel' }, token);
  const calls = [];
  const request = { post: async (url) => {
    const pathname = new URL(url).pathname;
    calls.push(pathname.split('/').pop());
    const response = await controlRequest(server, 'POST', pathname, undefined, token);
    return { ok: () => response.status === 200, status: () => response.status, json: async () => response.json };
  } };
  const read = fs.readFileSync;
  let controller;
  fs.readFileSync = () => token;
  try { controller = new MockController(request); } finally { fs.readFileSync = read; }
  let original;
  await assert.rejects(() => controller.verify(), (error) => { original = error; return error instanceof AggregateError; });
  const outer = teardownError([{ phase: 'verify', error: original }]);
  assert.equal(outer.errors[0], original);
  assert.equal(outer.errors[0].errors[0].status, 409);
  assert.deepEqual(outer.diagnostic.failures[0].rejectionDetails, [{
    ordinal: 1, stage: 'dispatch', category: 'route', method: 'POST', candidates: [], omittedCandidates: 0,
  }]);
  assert.equal(outer.message.includes('"stage":"dispatch"'), true);
  assert.equal(JSON.stringify(outer).includes('private-raw-secret-sentinel'), false);
  assert.deepEqual(calls, ['verify', 'reset']);
  assert.equal(server.fixtureState(), null);
});

function privateController(t, { verifyResult = (result) => result, resetFailure, receiptPath } = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'webui-private-test-'));
  fs.chmodSync(directory, 0o700);
  const token = 'only-the-controller-knows-this-token';
  const tokenFile = path.join(directory, 'token');
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  const receipt = receiptPath || path.join(directory, 'receipt.jsonl');
  const saved = [process.env.VPSADMIN_FIXTURE_TOKEN_FILE, process.env.VPSADMIN_FIXTURE_PRIVATE_RECEIPT];
  process.env.VPSADMIN_FIXTURE_TOKEN_FILE = tokenFile;
  process.env.VPSADMIN_FIXTURE_PRIVATE_RECEIPT = receipt;
  t.after(() => {
    for (const [key, value] of [['VPSADMIN_FIXTURE_TOKEN_FILE', saved[0]], ['VPSADMIN_FIXTURE_PRIVATE_RECEIPT', saved[1]]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  let replies = 0;
  const definition = () => ({ routes: [{
    id: 'read', method: 'GET', path: '/v7.0/users/3', min: 0, max: 2,
    response: () => { if (++replies > 1) throw new Error('private-raw-secret-sentinel'); return { json: {} }; },
  }] });
  const server = createFixtureServer({ controlToken: token, scenarios: {
    'support-pages': definition, 'incident-escalation': definition,
  } });
  const calls = [];
  const context = { post: async (url, { data }) => {
    const operation = new URL(url).pathname;
    calls.push(operation.split('/').pop());
    const response = await controlRequest(server, 'POST', operation, data, token);
    if (operation.endsWith('/reset') && resetFailure) throw resetFailure;
    return { ok: () => response.status === 200, status: () => response.status,
      json: async () => operation.endsWith('/verify') ? verifyResult(response.json) : response.json };
  } };
  const controller = new (require('./mock-controller.cjs').MockController)(context);
  return { controller, context, server, token, calls, directory, receipt,
    read: () => fs.readFileSync(receipt, 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
    call: (method, url, body, options) => controlRequest(server, method, url, body, token, options) };
}

// Offline comparison uses the documented byte framing independently of display.
function candidateFingerprint(beginId, pathname) {
  return require('node:crypto').createHash('sha256').update(Buffer.concat([
    Buffer.from('vpsadmin-fixture-path-v1', 'utf8'), Buffer.from([0]),
    Buffer.from(beginId, 'utf8'), Buffer.from([0]), Buffer.from(pathname, 'utf8'),
  ])).digest('hex');
}

test('private pre-reset capture binds two real descriptor paths to exact rejection ordinals', async (t) => {
  const h = privateController(t);
  await h.controller.begin('support-pages');
  const first = '/v7.0/vpses/101/maintenance_windows';
  const second = '/v7.0/users/3/known_devices';
  assert.equal((await h.call('GET', `${first}?token=private-raw-secret-sentinel#private-raw-secret-sentinel`)).status, 599);
  assert.equal((await h.call('GET', '/v7.0/users/3')).status, 200);
  // A preflight rejection and dispatch+transport response failures do not have
  // the same multiplicity as the requests array.
  const scenario = h.server.fixtureState();
  assert.equal((await h.call('OPTIONS', first, undefined, { headers: {
    'access-control-request-method': 'GET', origin: 'private-raw-secret-sentinel',
  } })).status, 599);
  assert.equal((await h.call('GET', second)).status, 599);
  assert.equal((await h.call('GET', '/v7.0/users/3', undefined, { responseFailure: new Error('private-raw-secret-sentinel') })).status, 500);
  const before = h.server.fixtureState();
  assert.equal(before.rejected, 5);
  assert.notDeepEqual(before.requests.map((row) => row.path), before.rejectionDetails.map((row) => row.pathname));
  let original;
  await assert.rejects(() => h.controller.verify(), (error) => { original = error; return error.errors[0].status === 409; });
  assert.equal(original.errors.length, 1);
  assert.equal(h.server.fixtureState(), null);
  const [begin, verify] = h.read();
  assert.equal(verify.complete, true);
  assert.equal(verify.scenario, 'support-pages');
  assert.equal(verify.begin_id, begin.begin_id);
  assert.equal(verify.suite, require('node:fs').realpathSync(require('node:path').join(__dirname, '..')));
  assert.deepEqual(verify.rejectionDetails.map(({ ordinal, stage, pathname }) => [ordinal, stage, pathname]), [
    [1, 'dispatch', first], [2, 'preflight', first], [3, 'dispatch', second],
    [4, 'dispatch', '/v7.0/users/3'], [5, 'transport', '/v7.0/users/3'],
  ]);
  assert.equal(verify.rejected, 5);
  assert.equal(verify.omittedRejections, 0);
  assert.equal(verify.redactedPathnames, 0);
  for (const row of verify.rejectionDetails) {
    assert.deepEqual(row.pathname_fingerprint, { format: 'vpsadmin-fixture-path-v1', sha256: candidateFingerprint(begin.begin_id, row.pathname) });
  }
  assert.equal(verify.rejectionDetails[0].pathname_fingerprint.sha256, verify.rejectionDetails[1].pathname_fingerprint.sha256);
  assert.notEqual(verify.rejectionDetails[0].pathname_fingerprint.sha256, verify.rejectionDetails[2].pathname_fingerprint.sha256);
  assert.deepEqual(h.calls, ['begin', 'verify', 'reset']);
  assert.equal(JSON.stringify(verificationSummary(before)).includes(first), false);
  assert.equal(JSON.stringify(original).includes('/v7.0'), false);
  assert.equal(require('node:fs').readFileSync(h.receipt, 'utf8').includes('private-raw-secret-sentinel'), false);
  assert.equal(require('node:fs').statSync(h.receipt).mode & 0o777, 0o600);
  assert.equal(scenario.rejected, 1);
  await h.controller.begin('incident-escalation');
  await h.controller.verify();
  const records = h.read();
  assert.equal(records.length, 4);
  assert.notEqual(records[0].begin_id, records[2].begin_id);
  assert.equal(records[3].scenario, 'incident-escalation');
  assert.deepEqual(records[3].rejectionDetails, []);
});

test('private path formatting redacts opaque parameters, unknown components, auth and invalid paths', async (t) => {
  const h = privateController(t);
  await h.controller.begin('support-pages');
  for (const url of [
    '/v7.0/vpses/users/maintenance_windows', // Known word, but a parameter position.
    '/v7.0/vpses/101/private-raw-secret-sentinel',
    '/v7.0/users/3/tokens/private-raw-secret-sentinel',
    '/v7.0/users/%73ecret', '/not-api/private-raw-secret-sentinel',
    `/v7.0/users/${'9'.repeat(513)}`,
    '/v7.0/users/current/known_devices', // A shorter literal endpoint must not win.
  ]) await h.call('GET', url, { token: 'private-raw-secret-sentinel' });
  await assert.rejects(() => h.controller.verify(), (error) => error.errors[0].status === 409 && error.errors.length === 2);
  const verify = h.read()[1];
  assert.equal(verify.complete, false);
  assert.equal(verify.redactedPathnames, 7);
  assert.equal(verify.rejectionDetails[0].pathname, '/v7.0/vpses/[redacted]/maintenance_windows');
  assert.equal(verify.rejectionDetails[1].pathname, null);
  assert.equal(verify.rejectionDetails[2].pathname, null);
  assert.equal(verify.rejectionDetails[3].pathname, '/v7.0/users/[redacted]');
  assert.equal(verify.rejectionDetails[4].pathname, null);
  assert.equal(verify.rejectionDetails[5].pathname, null);
  assert.equal(verify.rejectionDetails[6].pathname, '/v7.0/users/[redacted]/known_devices');
  const bytes = require('node:fs').readFileSync(h.receipt, 'utf8');
  assert.equal(bytes.includes('private-raw-secret-sentinel'), false);
  assert.equal(bytes.includes('%73ecret'), false);
  assert.equal(h.server.fixtureState(), null);
});

test('private capture retains bounded details and marks malformed or wrong-scenario verification incomplete', async (t) => {
  for (const kind of ['entries', 'malformed', 'scenario', 'ordinal', 'secret-fields']) {
    await t.test(kind, async (t) => {
      const h = privateController(t, { verifyResult: (result) => {
        if (kind === 'malformed') return { ...result, rejected: 'private-raw-secret-sentinel' };
        if (kind === 'scenario') return { ...result, scenario: 'incident-escalation' };
        if (kind === 'ordinal') return { ...result, rejectionDetails: result.rejectionDetails.map((row) => ({ ...row, ordinal: 99 })) };
        return { ...result, state: 'private-raw-secret-sentinel', description: 'private-raw-secret-sentinel',
          rejectionDetails: result.rejectionDetails.map((row) => ({ ...row, url: 'private-raw-secret-sentinel', headers: 'private-raw-secret-sentinel',
            body: 'private-raw-secret-sentinel', error: 'private-raw-secret-sentinel', unknown: 'private-raw-secret-sentinel' })) };
      } });
      await h.controller.begin('support-pages');
      for (let i = 0; i < (kind === 'entries' ? 101 : 1); i += 1) await h.call('GET', '/v7.0/vpses/101/maintenance_windows');
      await assert.rejects(() => h.controller.verify(), (error) => error.errors[0].status === 409);
      const verify = h.read()[1];
      assert.equal(verify.complete, kind === 'secret-fields');
      if (kind === 'entries') {
        assert.equal(verify.rejected, 101);
        assert.equal(verify.rejectionDetails.length, 100);
        assert.equal(verify.omittedRejections, 1);
      }
      assert.equal(require('node:fs').readFileSync(h.receipt, 'utf8').includes('private-raw-secret-sentinel'), false);
      assert.equal(h.server.fixtureState(), null);
    });
  }
});

test('capture write/read/reset failures preserve original errors and still attempt reset', async (t) => {
  for (const kind of ['write', 'json', 'reset']) {
    await t.test(kind, async (t) => {
      const original = new Error('private-raw-secret-sentinel');
      const h = privateController(t, {
        ...(kind === 'write' ? { receiptPath: 'relative-private-raw-secret-sentinel' } : {}),
        ...(kind === 'json' ? { verifyResult: () => { throw original; } } : {}),
        ...(kind === 'reset' ? { resetFailure: original } : {}),
      });
      await h.controller.begin('support-pages');
      if (kind !== 'json') await h.call('GET', '/v7.0/vpses/101/maintenance_windows');
      await assert.rejects(() => h.controller.verify(), (error) => {
        assert.equal(error.errors.includes(original), kind !== 'write');
        if (kind !== 'json') assert.equal(error.errors[0].status, 409);
        assert.equal(JSON.stringify(error).includes('private-raw-secret-sentinel'), false);
        return true;
      });
      assert.deepEqual(h.calls, ['begin', 'verify', 'reset']);
      assert.equal(h.server.fixtureState(), null);
    });
  }
});

test('private receipt event and byte limits preserve earlier records and expose capture exhaustion', async (t) => {
  for (const kind of ['events', 'bytes']) {
    await t.test(kind, async (t) => {
      const h = privateController(t);
      await h.controller.begin('support-pages');
      const fs = require('node:fs');
      const first = fs.readFileSync(h.receipt, 'utf8');
      if (kind === 'bytes') fs.appendFileSync(h.receipt, ' '.repeat(1024 * 1024 - Buffer.byteLength(first) - 200));
      if (kind === 'events') {
        await h.controller.verify();
        for (let i = 0; i < 126; i += 1) { await h.controller.begin('support-pages'); await h.controller.verify(); }
        await h.controller.begin('support-pages');
      }
      await assert.rejects(() => h.controller.verify(), (error) => error.errors.some((item) => item.message === 'Private fixture capture incomplete'));
      const bytes = fs.readFileSync(h.receipt, 'utf8');
      assert.equal(bytes.startsWith(first), true);
      assert.ok(Buffer.byteLength(bytes) <= 1024 * 1024);
      assert.ok(bytes.includes('"kind":"capture-limit"'));
      assert.equal(h.server.fixtureState(), null);
    });
  }
});

test('actual journey still verifies, resets and disposes after private capture failure', async (t) => {
  const priorMock = process.env.VPSADMIN_WEBUI_MOCK;
  process.env.VPSADMIN_WEBUI_MOCK = '1';
  t.after(() => { if (priorMock === undefined) delete process.env.VPSADMIN_WEBUI_MOCK; else process.env.VPSADMIN_WEBUI_MOCK = priorMock; });
  const h = privateController(t, { receiptPath: 'relative-private-raw-secret-sentinel' });
  const disposal = new Error('private-raw-secret-sentinel');
  h.context.dispose = async () => { h.calls.push('dispose'); throw disposal; };
  const hooks = {};
  require('./mock-journey.cjs').mockJourney({ beforeAll: (fn) => { hooks.begin = fn; }, afterAll: (fn) => { hooks.end = fn; } }, 'support-pages');
  await hooks.begin({ playwright: { request: { newContext: async () => h.context } } });
  await h.call('GET', '/v7.0/vpses/101/maintenance_windows');
  await assert.rejects(hooks.end, (error) => {
    assert.equal(error.errors[0].errors[0].status, 409);
    assert.equal(error.errors[1], disposal);
    assert.equal(JSON.stringify(error).includes('private-raw-secret-sentinel'), false);
    return true;
  });
  assert.deepEqual(h.calls, ['begin', 'verify', 'reset', 'dispose']);
  assert.equal(h.server.fixtureState(), null);
});

test('private fingerprints correlate exact redacted paths within one begin and survive reset', async (t) => {
  const h = privateController(t);
  const paths = [
    '/not-api/private-raw-secret-sentinel/one',
    '/not-api/private-raw-secret-sentinel/two',
    '/v7.0/vpses/opaque-one/unmapped_child',
    '/v7.0/vpses/opaque-two/unmapped_child',
    '/oauth2/authorize/private-raw-secret-sentinel',
    '/not-api/%4A', '/not-api/%4a', '/not-api/J',
  ];
  await h.controller.begin('support-pages');
  for (const pathname of paths) await h.call('GET', pathname, { token: 'private-raw-secret-sentinel' });
  await h.call('GET', `${paths[0]}?token=private-raw-secret-sentinel#private-raw-secret-sentinel`);
  await h.call('GET', `http://another-origin.invalid${paths[0]}?different=private-raw-secret-sentinel`);
  const before = h.server.fixtureState();
  let original;
  await assert.rejects(() => h.controller.verify(), (error) => { original = error; return error.errors[0].status === 409; });
  assert.equal(h.server.fixtureState(), null);
  const [begin, verify] = h.read();
  assert.equal(verify.complete, false);
  assert.equal(verify.omittedRejections, 0);
  assert.equal(verify.redactedPathnames, paths.length + 2);
  const rows = verify.rejectionDetails;
  assert.deepEqual(rows.map((row) => row.ordinal), Array.from({ length: paths.length + 2 }, (_, index) => index + 1));
  assert.equal(rows.every((row) => row.pathname === null && row.stage === 'dispatch' && row.category === 'route' && row.method === 'GET'), true);
  const fingerprints = rows.map((row) => row.pathname_fingerprint.sha256);
  for (let index = 0; index < paths.length; index += 1) {
    assert.deepEqual(rows[index].pathname_fingerprint, { format: 'vpsadmin-fixture-path-v1', sha256: candidateFingerprint(begin.begin_id, paths[index]) });
    assert.match(fingerprints[index], /^[a-f0-9]{64}$/);
  }
  assert.equal(new Set(fingerprints.slice(0, paths.length)).size, paths.length);
  assert.equal(fingerprints[0], fingerprints.at(-1));
  assert.equal(fingerprints[0], fingerprints.at(-2));
  assert.notEqual(fingerprints[0], candidateFingerprint(begin.begin_id, `${paths[0]}-wrong-candidate`));
  // Neither decoding nor percent-escape case folding is part of the framing.
  assert.equal(new Set(fingerprints.slice(5, 8)).size, 3);
  const privateBytes = require('node:fs').readFileSync(h.receipt, 'utf8');
  assert.equal(privateBytes.includes('private-raw-secret-sentinel'), false);
  assert.equal(privateBytes.includes('another-origin.invalid'), false);
  const publicBytes = JSON.stringify(verificationSummary({ ...before, begin_id: begin.begin_id,
    rejectionDetails: before.rejectionDetails.map((row, index) => ({ ...row, pathname_fingerprint: rows[index].pathname_fingerprint })),
  }));
  assert.equal(publicBytes.includes('private-raw-secret-sentinel'), false);
  assert.equal(publicBytes.includes(begin.begin_id), false);
  assert.equal(publicBytes.includes('vpsadmin-fixture-path-v1'), false);
  for (const digest of fingerprints) {
    assert.equal(publicBytes.includes(digest), false);
    assert.equal(original.message.includes(digest), false);
    assert.equal(JSON.stringify(original).includes(digest), false);
  }
  await h.controller.begin('support-pages');
  await h.call('GET', paths[0]);
  await assert.rejects(() => h.controller.verify(), (error) => error.errors[0].status === 409);
  assert.equal(h.server.fixtureState(), null);
  const [, , secondBegin, secondVerify] = h.read();
  assert.equal(secondBegin.scenario, begin.scenario);
  assert.notEqual(secondBegin.begin_id, begin.begin_id);
  assert.equal(secondVerify.begin_id, secondBegin.begin_id);
  assert.equal(secondVerify.rejectionDetails[0].ordinal, 1);
  assert.equal(secondVerify.rejectionDetails[0].pathname_fingerprint.sha256, candidateFingerprint(secondBegin.begin_id, paths[0]));
  assert.notEqual(secondVerify.rejectionDetails[0].pathname_fingerprint.sha256, fingerprints[0]);
});

test('private fingerprints reject invalid UTF8 and oversize inputs without hashing a prefix', async (t) => {
  const values = [undefined, null, 3, '', '\ud800',
    `/${'x'.repeat(16383)}`, `/${'x'.repeat(16384)}`,
    `/${'é'.repeat(8191)}x`, `/${'é'.repeat(8192)}`,
  ];
  const h = privateController(t, { verifyResult: (result) => ({ ...result,
    rejectionDetails: result.rejectionDetails.map((row, index) => ({ ...row, pathname: values[index] })),
  }) });
  await h.controller.begin('support-pages');
  for (const _ of values) await h.call('GET', '/not-api/private-raw-secret-sentinel');
  await assert.rejects(() => h.controller.verify(), (error) => error.errors[0].status === 409);
  assert.equal(h.server.fixtureState(), null);
  const [begin, verify] = h.read();
  assert.equal(verify.complete, false);
  for (const [index, row] of verify.rejectionDetails.entries()) {
    const fingerprint = row.pathname_fingerprint;
    assert.equal(row.ordinal, index + 1);
    assert.equal(row.pathname, null);
    assert.equal(fingerprint.format, 'vpsadmin-fixture-path-v1');
    if ([5, 7].includes(index)) {
      assert.equal(Buffer.byteLength(values[index], 'utf8'), 16384);
      assert.equal(fingerprint.sha256, candidateFingerprint(begin.begin_id, values[index]));
      assert.equal(fingerprint.unavailable, undefined);
    } else {
      assert.equal(fingerprint.unavailable, index < 5 ? 'invalid' : 'oversize');
      assert.equal(Object.hasOwn(fingerprint, 'sha256'), false);
    }
  }
});

test('0237 admin swap locale persistence retains exact single-use requests and private role state', async () => {
  const { vpsAdminOps } = require('./mock/scenarios/vps-admin-ops.cjs');
  const { vpsFrame } = require('./mock/scenarios/vps-lifecycle.cjs');
  const { metadata, readCapture } = require('./mock/metadata.cjs');
  const { withSession, sharedActions, mergeActions } = require('./mock/session.cjs');
  const { wire } = require('./mock/http.cjs');
  const fresh = () => {
    const definition = vpsAdminOps();
    return { definition, scenario: new Scenario('admin-swap-locale', withSession(definition)) };
  };
  const incoming = (locale, write = false) => ({
    method: write ? 'PUT' : 'GET', url: '/v7.0/users/1',
    headers: { authorization: 'Bearer fixture-access-1', 'accept-language': locale, ...(write ? { 'content-type': 'application/json' } : {}) },
    rawBody: write ? JSON.stringify({ user: { language: locale === 'cs' ? 2 : 1 } }) : '',
  });
  const denied = async (scenario, definition, req) => {
    const counts = structuredClone(scenario.result().counts);
    const state = structuredClone(definition.state);
    assert.equal((await scenario.dispatch(req)).status, 599);
    assert.deepEqual(scenario.result().counts, counts);
    assert.deepEqual(definition.state, state);
  };
  const create = async (scenario, id) => {
    const reply = await scenario.dispatch({ method: 'POST', url: '/v7.0/vpses',
      headers: { authorization: 'Bearer fixture-access-1', 'content-type': 'application/json' },
      rawBody: JSON.stringify({ vps: { hostname: `webui-admin-swap-${id === 405 ? 'a' : 'b'}-focused0237`, os_template: 31,
        cpu: 1, memory: 1024, swap: 0, diskspace: 1024, ipv4: 0, ipv4_private: 0, ipv6: 0, user: 2, node: id === 405 ? 13 : 23, start: true, info: '' } }) });
    assert.equal(reply.status, 200);
    assert.equal(scenario.requests.at(-1).id, `create-${id}`);
  };
  const { definition, scenario } = fresh();
  const baseline = vpsFrame([401, 402, 403, 404, 405, 406, 407, 408, 409, 410]).definition();
  assert.deepEqual(definition.session.actionsByRole.user, baseline.session.actionsByRole.user);
  assert.deepEqual(definition.session.actionsByRole.admin.user, [...baseline.session.actionsByRole.admin.user, 'update']);
  assert.notEqual(definition.session.actionsByRole.admin.user, definition.session.actionsByRole.user.user);
  for (const locale of ['en', 'cs']) {
    const captured = readCapture(`admin.${locale}.json`).response;
    const projected = metadata({ role: 'admin', language: locale, actions: mergeActions(sharedActions, definition.session.actionsByRole.admin) }).response;
    assert.deepEqual(projected.resources.language.actions.index, captured.resources.language.actions.index);
    assert.deepEqual(projected.resources.user.actions.update, captured.resources.user.actions.update);
    const member = metadata({ role: 'user', language: locale, actions: mergeActions(sharedActions, definition.session.actionsByRole.user) }).response;
    assert.equal(member.resources.language.actions.index, undefined);
    assert.equal(member.resources.user.actions.update, undefined);
  }
  for (const id of ['session.languages', 'session.description']) {
    const expected = new Scenario('baseline-session', withSession(baseline)).routes.find(r => r.id === id);
    const actual = scenario.routes.find(r => r.id === id);
    for (const field of ['method', 'path', 'min', 'max']) assert.equal(actual[field], expected[field]);
  }
  const originalAdmin = structuredClone(definition.state.userRows[1]);
  const originalMembers = structuredClone([definition.state.userRows[2], definition.state.userRows[3]]);
  for (const req of [incoming('cs'), incoming('cs', true), incoming('en'), incoming('en', true)]) await denied(scenario, definition, req);
  await create(scenario, 405);
  await denied(scenario, definition, incoming('cs'));
  await create(scenario, 406);
  const originalVps = structuredClone(definition.state.rows);
  await denied(scenario, definition, incoming('cs', true));
  await denied(scenario, definition, incoming('en'));
  await denied(scenario, definition, incoming('en', true));
  for (const [locale, write] of [['cs', false], ['cs', true], ['en', false], ['en', true]]) {
    const good = incoming(locale, write);
    for (const headers of [{}, { ...good.headers, authorization: 'Bearer fixture-access-2' },
      { ...good.headers, authorization: 'Bearer unknown', 'x-haveapi-oauth2-token': 'fixture-access-1' },
      { ...good.headers, authorization: undefined, 'x-haveapi-oauth2-token': 'fixture-access-1' },
      { ...good.headers, 'accept-language': 'de' }, { ...good.headers, 'accept-language': locale === 'cs' ? 'en' : 'cs' }]) {
      await denied(scenario, definition, { ...good, headers });
    }
    await denied(scenario, definition, { ...good, url: '/v7.0/users/4' });
    await denied(scenario, definition, { ...good, url: good.url + '?extra=1' });
    await denied(scenario, definition, { ...good, method: 'POST' });
    if (write) {
      const language = locale === 'cs' ? 2 : 1;
      for (const body of [{}, { user: {} }, { user: { language: String(language) } }, { user: { language: null } },
        { user: { language, extra: true } }, { user: { language }, extra: {} }, { user: { language: locale === 'cs' ? 1 : 2 } }]) {
        await denied(scenario, definition, { ...good, rawBody: JSON.stringify(body) });
      }
      await denied(scenario, definition, { ...good, rawBody: '{broken' });
      await denied(scenario, definition, { ...good, headers: { ...good.headers, 'content-type': 'application/x-www-form-urlencoded' }, rawBody: 'user%5Blanguage%5D=' + language });
      await denied(scenario, definition, { ...good, headers: { ...good.headers, 'content-type': undefined } });
    } else {
      for (const rawBody of ['null', '{}']) await denied(scenario, definition, { ...good, headers: { ...good.headers, 'content-type': 'application/json' }, rawBody });
    }
    const before = structuredClone(definition.state.userRows[1]);
    const response = await scenario.dispatch(good);
    assert.equal(response.status, 200);
    const id = `locale.${locale}.${write ? 'update' : 'show'}`;
    assert.equal(scenario.requests.at(-1).id, id);
    const row = response.json.response.user;
    const expectedLanguage = write ? (locale === 'cs' ? 2 : 1) : before.language.id;
    assert.deepEqual(response.json.response._meta.path_params, [1]);
    assert.deepEqual(row._meta.path_params, [1]);
    assert.equal(row.language.id, expectedLanguage);
    assert.deepEqual(row.language._meta.path_params, [expectedLanguage]);
    const expected = structuredClone(before);
    if (write) expected.language = structuredClone(row.language);
    assert.deepEqual(definition.state.userRows[1], expected);
    assert.deepEqual(row, wire(expected));
    await denied(scenario, definition, good);
  }
  assert.deepEqual(definition.state.userRows[1], originalAdmin);
  assert.deepEqual([definition.state.userRows[2], definition.state.userRows[3]], originalMembers);
  assert.deepEqual(definition.state.rows, originalVps);
  assert.deepEqual(definition.state.mutations, ['create-405', 'create-406']);
  for (const id of ['locale.cs.show', 'locale.cs.update', 'locale.en.show', 'locale.en.update']) {
    const route = scenario.routes.find(r => r.id === id);
    assert.equal(route.min, 1); assert.equal(route.max, 1); assert.equal(route.count, 1);
  }
});

{
  const { vpsAdminCore } = require('./mock/scenarios/vps-admin-core.cjs');
  const { vpsLifecycle, vpsFrame } = require('./mock/scenarios/vps-lifecycle.cjs');
  const { vpsUserCore } = require('./mock/scenarios/vps-user-core.cjs');
  const { metadata, readCapture } = require('./mock/metadata.cjs');
  const { withSession, sharedActions, mergeActions } = require('./mock/session.cjs');
  const fresh = (factory) => { const definition = factory(); return { definition, scenario: new Scenario('0239', withSession(definition)) }; };
  const get = (url, headers = { authorization: 'Bearer fixture-access-1' }, rawBody = '') => ({ method: 'GET', url, headers, rawBody });
  const json = (method, url, body, identity = 2, locale) => ({ method, url, headers: { authorization: `Bearer fixture-access-${identity}`, 'content-type': 'application/json', ...(locale ? { 'accept-language': locale } : {}) }, rawBody: JSON.stringify(body) });
  const denied = async ({ scenario, definition }, req) => {
    const counts = structuredClone(scenario.result().counts), state = structuredClone(definition.state);
    assert.equal((await scenario.dispatch(req)).status, 599);
    assert.deepEqual(scenario.result().counts, counts); assert.deepEqual(definition.state, state);
  };
  const create = async ({ scenario }, userCore) => {
    const vps = { hostname: (userCore ? 'webui-custom' : 'webui-vps') + '-focused0239', os_template: 31, cpu: 1, memory: 1024, swap: 0, diskspace: 10240, ipv4: 0, ipv4_private: 0, ipv6: 0, location: 12, user_namespace_map: 111 };
    if (userCore) Object.assign(vps, { user_data_format: 'script', user_data_content: "#!/bin/sh\r\nprintf 'webui custom create\\n' > /root/webui-custom-create.txt\r\n" });
    const reply = await scenario.dispatch(json('POST', '/v7.0/vpses', { vps }));
    assert.equal(reply.status, 200); assert.equal(scenario.requests.at(-1).id, userCore ? 'create-402' : 'create-401');
  };

  test('0239 owning state-log query adds only the exact admin empty-body alternative', async () => {
    const current = fresh(vpsAdminCore), { scenario, definition } = current;
    const url = '/v7.0/vpses/402/state_logs?_meta%5Bincludes%5D=user';
    const route = scenario.routes.find(r => r.id === 'vps.logs-402'); assert.equal(route.min, 0); assert.equal(route.max, 300);
    for (const headers of [{}, { authorization: 'Bearer fixture-access-2' }, { authorization: 'Bearer unknown', 'x-haveapi-oauth2-token': 'fixture-access-1' }, { 'x-haveapi-oauth2-token': 'fixture-access-1' }]) await denied(current, get(url, headers));
    for (const rawBody of ['null', '{}']) await denied(current, get(url, { authorization: 'Bearer fixture-access-1', 'content-type': 'application/json' }, rawBody));
    for (const bad of [url + '&extra=1', url + '&state_log%5Blimit%5D=25', url.replace('=user', '=node'), url.replace('/402/', '/401/'), url.replace('/402/', '/403/')]) await denied(current, get(bad));
    await denied(current, { ...get(url), method: 'POST' });
    const original = structuredClone(definition.state), reply = await scenario.dispatch(get(url));
    assert.equal(reply.status, 200); assert.deepEqual(reply.json.response.state_logs, []); assert.equal(reply.json.response._meta.total_count, 0); assert.deepEqual(definition.state, original);
    for (const legacy of ['/v7.0/vpses/402/state_logs', '/v7.0/vpses/402/state_logs?state_log%5Blimit%5D=25']) assert.equal((await scenario.dispatch(get(legacy, {}))).status, 200);
    assert.equal(scenario.result().counts['vps.logs-402'], 3);
    const other = scenario.routes.find(r => r.id === 'vps.logs-401'); assert.equal(other.match, undefined); assert.equal(other.min, 0); assert.equal(other.max, 300);
  });

  test('0239 resolver callbacks change canonical associations with private IDs and restore the existing row', async () => {
    for (const userCore of [false, true]) {
      const current = fresh(userCore ? vpsUserCore : vpsLifecycle), { scenario, definition } = current, id = userCore ? 402 : 401;
      await create(current, userCore); const initial = structuredClone(definition.state.rows[id]), resolver = definition.state.rows[id].dns_resolver;
      const url = `/v7.0/vpses/${id}`;
      await denied(current, json('PUT', url, { vps: { dns_resolver: 34 } }));
      await denied(current, json('PUT', url, { vps: { dns_resolver: null, extra: true } }));
      const manual = await scenario.dispatch(json('PUT', url, { vps: { dns_resolver: null } })); assert.equal(manual.status, 200);
      assert.deepEqual(definition.state.rows[id], { ...initial, dns_resolver: null, dns_resolver_id: null });
      const show = await scenario.dispatch(get(url, { authorization: 'Bearer fixture-access-2' })); assert.equal(show.status, 200); assert.equal(show.json.response.vps.dns_resolver, null); assert.equal(Object.hasOwn(show.json.response.vps, 'dns_resolver_id'), false);
      if (userCore) {
        const managed = await scenario.dispatch(json('PUT', url, { vps: { dns_resolver: 33 } })); assert.equal(managed.status, 200);
        assert.equal(definition.state.rows[id].dns_resolver, resolver); assert.deepEqual(definition.state.rows[id], initial);
        const restored = await scenario.dispatch(get(url, { authorization: 'Bearer fixture-access-2' })); assert.equal(restored.json.response.vps.dns_resolver.id, 33); assert.deepEqual(restored.json.response.vps.dns_resolver._meta.path_params, [33]);
        assert.equal(scenario.result().counts['resolver.manual'], 1); assert.equal(scenario.result().counts['resolver.managed'], 1);
      } else assert.equal(scenario.result().counts['resolver-manual'], 1);
    }
  });

  test('0239 member locale writes preserve existing self-read bounds, exact state and projection isolation', async () => {
    const current = fresh(vpsUserCore), { scenario, definition } = current;
    const baseline = vpsFrame([401, 402, 403]).definition().session.actionsByRole;
    assert.deepEqual(definition.session.actionsByRole.admin.user, baseline.admin.user);
    assert.equal(definition.session.actionsByRole.admin.language, undefined);
    assert.deepEqual(definition.session.actionsByRole.user.user, [...baseline.user.user, 'update']);
    assert.deepEqual(definition.session.actionsByRole.user.language, ['show', 'index']);
    const memberRead = scenario.routes.filter(r => r.method === 'GET' && r.path === '/v7.0/users/2'); assert.equal(memberRead.length, 1); assert.equal(memberRead[0].id, 'member-2'); assert.equal(memberRead[0].min, 0); assert.equal(memberRead[0].max, 300);
    for (const locale of ['en', 'cs']) {
      const capture = readCapture(`user.${locale}.json`).response;
      const projected = metadata({ role: 'user', language: locale, actions: mergeActions(sharedActions, definition.session.actionsByRole.user) }).response;
      assert.deepEqual(projected.resources.language.actions.index, capture.resources.language.actions.index); assert.deepEqual(projected.resources.user.actions.update, capture.resources.user.actions.update);
      const admin = metadata({ role: 'admin', language: locale, actions: mergeActions(sharedActions, definition.session.actionsByRole.admin) }).response;
      assert.equal(admin.resources.language.actions.index, undefined); assert.equal(admin.resources.user.actions.update, undefined);
    }
    const write = locale => json('PUT', '/v7.0/users/2', { user: { language: locale === 'cs' ? 2 : 1 } }, 2, locale);
    await denied(current, write('cs')); await denied(current, write('en')); await create(current, true); await denied(current, write('en'));
    const members = structuredClone(definition.state.userRows), vps = structuredClone(definition.state.rows);
    for (const locale of ['cs', 'en']) {
      const good = write(locale), language = locale === 'cs' ? 2 : 1;
      for (const headers of [{}, { ...good.headers, authorization: 'Bearer fixture-access-1' }, { ...good.headers, authorization: 'Bearer fixture-access-3' }, { ...good.headers, authorization: undefined, 'x-haveapi-oauth2-token': 'fixture-access-2' }, { ...good.headers, authorization: 'Bearer unknown', 'x-haveapi-oauth2-token': 'fixture-access-2' }, { ...good.headers, 'accept-language': 'de' }, { ...good.headers, 'accept-language': locale === 'cs' ? 'en' : 'cs' }]) await denied(current, { ...good, headers });
      for (const body of [{}, { user: {} }, { user: { language: String(language) } }, { user: { language: null } }, { user: { language: locale === 'cs' ? 1 : 2 } }, { user: { language, extra: true } }, { user: { language }, extra: {} }]) await denied(current, { ...good, rawBody: JSON.stringify(body) });
      await denied(current, { ...good, method: 'POST' }); await denied(current, { ...good, url: good.url + '?extra=1' }); await denied(current, { ...good, url: '/v7.0/users/3' });
      await denied(current, { ...good, rawBody: '{broken' }); await denied(current, { ...good, headers: { ...good.headers, 'content-type': 'application/x-www-form-urlencoded' }, rawBody: 'user%5Blanguage%5D=' + language });
      const read = await scenario.dispatch(get('/v7.0/users/2', { authorization: 'Bearer fixture-access-2', 'accept-language': locale })); assert.equal(read.status, 200); assert.equal(read.json.response.user.language.id, locale === 'cs' ? 1 : 2);
      const result = await scenario.dispatch(good); assert.equal(result.status, 200); assert.equal(result.json.response.user.language.id, language); assert.equal(result.json.response.user.language.code, locale); assert.deepEqual(result.json.response.user.language._meta.path_params, [language]); assert.deepEqual(result.json.response._meta.path_params, [2]); assert.deepEqual(result.json.response.user._meta.path_params, [2]);
      const expected = structuredClone(members[2]); expected.language = structuredClone(result.json.response.user.language); assert.deepEqual(definition.state.userRows[2], expected);
      await denied(current, good);
    }
    assert.deepEqual(definition.state.userRows, members); assert.deepEqual(definition.state.rows, vps); assert.equal(scenario.result().counts['member-2'], 2); assert.equal(scenario.result().counts['locale.cs.update'], 1); assert.equal(scenario.result().counts['locale.en.update'], 1);
    assert.deepEqual(definition.state.mutations, ['create-402']);
    for (const id of ['session.languages', 'session.description']) { const route = scenario.routes.find(r => r.id === id); const original = new Scenario('base', withSession(vpsFrame([401, 402, 403]).definition())).routes.find(r => r.id === id); for (const field of ['method', 'path', 'min', 'max']) assert.equal(route[field], original[field]); }
  });
}

test('0257 admin operations alone make the unused VPS list optional while preserving its contract', async () => {
  const { vpsAdminOps } = require('./mock/scenarios/vps-admin-ops.cjs');
  const { vpsFrame, vpsLifecycle } = require('./mock/scenarios/vps-lifecycle.cjs');
  const { vpsAdminCore } = require('./mock/scenarios/vps-admin-core.cjs');
  const { vpsUserCore } = require('./mock/scenarios/vps-user-core.cjs');
  const { vpsUserOps } = require('./mock/scenarios/vps-user-ops.cjs');
  const definition = vpsAdminOps(), scenario = new Scenario('optional-admin-list', definition);
  const route = definition.routes.find(r => r.id === 'vps.list');
  const original = vpsFrame([401, 402, 403, 404, 405, 406, 407, 408, 409, 410]).routes.find(r => r.id === 'vps.list');
  assert.deepEqual(Object.keys(route).sort(), Object.keys(original).sort());
  for (const key of Object.keys(original)) {
    if (key === 'min') assert.equal(route[key], 0);
    else if (typeof original[key] === 'function') assert.equal(route[key].toString(), original[key].toString());
    else assert.deepEqual(route[key], original[key]);
  }
  assert.equal(route.max, 300);
  assert.equal(scenario.result().missing.some(r => r.id === 'vps.list'), false);
  for (const factory of [vpsLifecycle, vpsAdminCore, vpsUserCore, vpsUserOps]) assert.equal(factory().routes.find(r => r.id === 'vps.list').min, 1);
  for (const mutation of definition.routes.filter(r => ['POST', 'PUT', 'DELETE'].includes(r.method))) {
    assert.equal(mutation.min, 1); assert.equal(mutation.max, 1);
  }
  const incoming = (url, headers = { authorization: 'Bearer fixture-access-1' }) => ({ method: 'GET', url, headers, rawBody: '' });
  const before = structuredClone(definition.state);
  for (const req of [incoming('/v7.0/vpses', {}), incoming('/v7.0/vpses', { authorization: 'Bearer unknown' }),
    incoming('/v7.0/vpses?unknown=1'), incoming('/v7.0/vpses?vps%5Blimit%5D=500')]) {
    const counts = structuredClone(scenario.result().counts);
    assert.equal((await scenario.dispatch(req)).status, 599);
    assert.deepEqual(scenario.result().counts, counts); assert.deepEqual(definition.state, before);
  }
  for (const url of ['/v7.0/vpses', '/v7.0/vpses?vps%5Blimit%5D=25']) {
    const reply = await scenario.dispatch(incoming(url)); assert.equal(reply.status, 200);
    assert.deepEqual(reply.json.response.vpses, []); assert.equal(reply.json.response._meta.total_count, 0);
  }
  assert.deepEqual(definition.state, before); assert.equal(scenario.result().counts['vps.list'], 2);
});

test('0257 user rescue boot retains its finite request and state while returning a typed empty VPS', async () => {
  const { vpsUserCore } = require('./mock/scenarios/vps-user-core.cjs');
  const definition = vpsUserCore(), scenario = new Scenario('typed-user-rescue', definition);
  const create = { vps: { hostname: 'webui-reinstall-focused0257', os_template: 31, cpu: 1, memory: 1024, swap: 0,
    diskspace: 10240, ipv4: 0, ipv4_private: 0, ipv6: 0, location: 12, user_namespace_map: 111 } };
  const call = (url, body) => ({ method: 'POST', url, headers: { authorization: 'Bearer fixture-access-2', 'content-type': 'application/json' }, rawBody: JSON.stringify(body) });
  assert.equal((await scenario.dispatch(call('/v7.0/vpses', create))).status, 200);
  const before = structuredClone(definition.state);
  for (const req of [call('/v7.0/vpses/403/boot', { vps: { os_template: 32 } }),
    call('/v7.0/vpses/403/boot', { vps: { os_template: 31, extra: true } }), call('/v7.0/vpses/404/boot', { vps: { os_template: 31 } })]) {
    const counts = structuredClone(scenario.result().counts); assert.equal((await scenario.dispatch(req)).status, 599);
    assert.deepEqual(scenario.result().counts, counts); assert.deepEqual(definition.state, before);
  }
  const route = scenario.routes.find(r => r.id === 'rescue.boot'); assert.equal(route.min, 1); assert.equal(route.max, 1); assert.equal(route.after, undefined);
  const reply = await scenario.dispatch(call('/v7.0/vpses/403/boot', { vps: { os_template: 31 } }));
  assert.equal(reply.status, 200); assert.deepEqual(reply.json.response.vps, {}); assert.equal(scenario.result().counts['rescue.boot'], 1);
  assert.deepEqual(definition.state, { ...before, mutations: [...before.mutations, 'rescue.boot'] });
  const state = structuredClone(definition.state), counts = structuredClone(scenario.result().counts);
  assert.equal((await scenario.dispatch(call('/v7.0/vpses/403/boot', { vps: { os_template: 31 } }))).status, 599);
  assert.deepEqual(scenario.result().counts, counts); assert.deepEqual(definition.state, state);
});

test('0260 user-core host reads retain their contract within the finite detail-poll envelope', async () => {
  const { vpsUserCore } = require('./mock/scenarios/vps-user-core.cjs');
  const { vpsFrame, vpsLifecycle } = require('./mock/scenarios/vps-lifecycle.cjs');
  const { vpsAdminCore } = require('./mock/scenarios/vps-admin-core.cjs');
  const { vpsAdminOps } = require('./mock/scenarios/vps-admin-ops.cjs');
  const { vpsUserOps } = require('./mock/scenarios/vps-user-ops.cjs');
  const definition = vpsUserCore(), scenario = new Scenario('finite-user-host-reads', definition);
  const host = definition.routes.find(r => r.id === 'host-addresses');
  const shared = vpsFrame([401, 402, 403]).routes.find(r => r.id === 'host-addresses');
  assert.equal(host.max, 7601);
  assert.deepEqual(Object.keys(host).sort(), Object.keys(shared).sort());
  for (const key of ['id', 'method', 'path', 'min', 'body', 'headers', 'match', 'after']) assert.deepEqual(host[key], shared[key]);
  assert.equal(shared.max, 300);
  for (const factory of [vpsLifecycle, vpsAdminCore, vpsAdminOps, vpsUserOps]) assert.equal(factory().routes.find(r => r.id === 'host-addresses').max, 300);
  const url = '/v7.0/host_ip_addresses?' + new URLSearchParams({
    'host_ip_address[network_interface]': '3402', 'host_ip_address[assigned]': 'false',
    'host_ip_address[version]': '4', 'host_ip_address[role]': 'public_access',
    'host_ip_address[limit]': '25', '_meta[includes]': 'ip_address',
  });
  const incoming = (target = url, body) => ({ ...request('GET', target, body),
    headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-access-2' } });
  for (const [req, id, category] of [
    [incoming(url.replace('3402', '9999')), 'host-addresses', 'query'],
    [incoming(url.replace('public_access', 'foreign')), 'host-addresses', 'query'],
    [incoming(url + '&unknown=1'), 'host-addresses', 'query'],
    [incoming(url, { unexpected: true }), 'host-addresses', 'body'],
    [{ ...incoming('/v7.0/vpses'), headers: { authorization: 'Bearer unknown' } }, 'vps.list', 'state'],
  ]) {
    const fresh = new Scenario('fresh-user-host-negative', vpsUserCore()), state = structuredClone(fresh.state);
    assert.equal((await fresh.dispatch(req)).status, 599);
    assert.equal(fresh.result().rejected, 1);
    assert.ok(Object.values(fresh.result().counts).every(count => count === 0));
    assert.ok(fresh.result().rejectionDetails[0].candidates.some(r => r.id === id && r.category === category));
    assert.deepEqual(fresh.state, state);
  }
  const state = structuredClone(scenario.state), response = host.response;
  const first = await scenario.dispatch(incoming());
  assert.equal(first.status, 200);
  assert.equal(first.json.response.host_ip_addresses.length, 1);
  assert.equal(first.json.response.host_ip_addresses[0].id, 902);
  assert.equal(first.json.response.host_ip_addresses[0].ip_address.prefix, 32);
  for (let count = 1; count < 7601; count += 1) assert.deepEqual(await scenario.dispatch(incoming()), first);
  const accepted = scenario.result();
  assert.equal(accepted.counts['host-addresses'], 7601); assert.equal(accepted.rejected, 0);
  assert.ok(Object.entries(accepted.counts).every(([id, count]) => id === 'host-addresses' || count === 0));
  assert.deepEqual(scenario.state, state);
  assert.equal((await scenario.dispatch(incoming())).status, 599);
  const exhausted = scenario.result();
  assert.deepEqual(exhausted.counts, accepted.counts); assert.equal(exhausted.rejected, 1);
  assert.deepEqual(exhausted.rejectionDetails[0].candidates, [{ id: 'host-addresses', category: 'maximum', min: 0, max: 7601, count: 7601 }]);
  assert.match(exhausted.failures.join('\n'), /host-addresses exceeded maximum 7601/);
  assert.deepEqual(scenario.state, state); assert.equal(host.response, response);
});
