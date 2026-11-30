const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

function exact(actual, expected, label) {
  if (typeof expected === 'function') {
    assert.notEqual(expected(actual), false, `${label} predicate rejected the request`);
  } else {
    assert.deepEqual(actual, expected, `${label} differs`);
  }
}

function queryValues(url) {
  const result = {};
  for (const key of new Set(url.searchParams.keys())) {
    const values = url.searchParams.getAll(key);
    result[key] = values.length === 1 ? values[0] : values;
  }
  return result;
}

function parseBody(raw, contentType = '') {
  if (!raw) return null;
  if (contentType.split(';')[0] === 'application/json') return JSON.parse(raw);
  if (contentType.split(';')[0] === 'application/x-www-form-urlencoded') {
    return queryValues(new URL(`http://fixture.invalid/?${raw}`));
  }
  return raw;
}

const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const rejectionCategories = {
  dispatch: ['parse', 'route', 'candidates', 'response'],
  preflight: ['origin', 'allowance', 'headers', 'route', 'query'],
  transport: ['url', 'read', 'dispatch', 'response'],
};
const candidateCategories = {
  dispatch: ['query', 'body', 'headers', 'state', 'maximum', 'order', 'response'],
  preflight: ['query'],
  transport: [],
};
const safeMethod = (method) => methods.includes(method) ? method : 'OTHER';
const candidateDetail = ({ id, min, max, count }, category) => ({ id, category, min, max, count });

function rejectionSummary(details) {
  const shown = details.filter((row) => row && Number.isSafeInteger(row.ordinal) && row.ordinal > 0
    && typeof row.stage === 'string' && Object.hasOwn(rejectionCategories, row.stage) && rejectionCategories[row.stage].includes(row.category)
    && (row.candidates === undefined || Array.isArray(row.candidates)))
    .slice(0, 10).map((row) => {
      const candidates = row.candidates || [];
      const shownCandidates = candidates.filter((candidate) => candidate && typeof candidate.id === 'string'
        && /^[a-zA-Z0-9_.:-]{1,80}$/.test(candidate.id)
        && candidateCategories[row.stage].includes(candidate.category)
        && [candidate.min, candidate.max, candidate.count].every((count) => Number.isSafeInteger(count) && count >= 0))
        .slice(0, 10).map(({ id, category, min, max, count }) => ({ id, category, min, max, count }));
      return {
        ordinal: row.ordinal, stage: row.stage, category: row.category,
        ...(row.method === undefined ? {} : { method: safeMethod(row.method) }),
        candidates: shownCandidates, omittedCandidates: candidates.length - shownCandidates.length,
      };
    });
  return { rejectionDetails: shown, omittedRejections: details.length - shown.length };
}

// Only authored obligation IDs and numeric counts belong in visible teardown
// output. The complete result remains available to verification itself.
function verificationSummary(result) {
  const missing = Array.isArray(result?.missing) ? result.missing : [];
  const shown = missing.filter((row) => row && typeof row.id === 'string'
    && /^[a-zA-Z0-9_.:-]{1,80}$/.test(row.id)
    && [row.min, row.max, row.count].every((count) => Number.isSafeInteger(count) && count >= 0))
    .slice(0, 10).map(({ id, min, max, count }) => ({ id, min, max, count }));
  return {
    missing: shown,
    omittedMissing: missing.length - shown.length,
    ...(Number.isSafeInteger(result?.rejected) && result.rejected >= 0 ? { rejected: result.rejected } : {}),
    ...(Array.isArray(result?.rejectionDetails) ? rejectionSummary(result.rejectionDetails) : {}),
  };
}

// A scenario is a finite request contract. There is deliberately no resource,
// authorization, transaction or token implementation behind the responses.
class Scenario {
  constructor(name, definition) {
    this.name = name;
    this.state = definition.state || {};
    this.fixtures = definition.fixtures || {};
    this.failures = [];
    this.rejectionDetails = [];
    this.requests = [];
    this.preflights = 0;
    this.routes = definition.routes.map((route) => ({ min: 1, max: 1, ...route, count: 0 }));
    this.preflightLimit = this.routes.reduce((total, route) => total + route.max, 0);
    const ids = this.routes.map((route) => route.id);
    assert.equal(new Set(ids).size, ids.length, 'Scenario route IDs must be unique');
    for (const route of this.routes) {
      assert.match(route.id, /^[a-zA-Z0-9_.:-]+$/);
      assert.ok(route.method && route.path, `Route ${route.id} requires method and path`);
      assert.ok(Number.isInteger(route.min) && Number.isInteger(route.max));
      assert.ok(route.min >= 0 && route.max >= route.min, `Invalid cardinality for ${route.id}`);
    }
  }

  recordRejection(stage, category, method, candidates = [], pathname) {
    this.rejectionDetails.push({ ordinal: this.failures.length, stage, category, method: safeMethod(method), candidates,
      ...(pathname === undefined ? {} : { pathname }) });
  }

  async dispatch({ method, url, headers = {}, rawBody = '' }) {
    const parsedUrl = new URL(url, 'http://fixture.invalid');
    const request = { method, url: parsedUrl, headers, rawBody };
    let check = 'parse';
    let selected;
    const rejectedCandidates = [];
    try {
      request.query = queryValues(parsedUrl);
      request.body = parseBody(rawBody, headers['content-type']);
      check = 'route';
      const candidates = this.routes.filter((route) => route.method === method && (
        typeof route.path === 'function' ? route.path(parsedUrl.pathname) : route.path === parsedUrl.pathname
      ));
      assert.ok(candidates.length, `Unexpected ${method} ${parsedUrl.pathname}`);
      check = 'candidates';
      const mismatches = [];
      for (const route of candidates) {
        let candidateCheck = 'query';
        try {
          exact(request.query, route.query === undefined ? {} : route.query, `${route.id} query`);
          candidateCheck = 'body';
          exact(request.body, route.body === undefined ? null : route.body, `${route.id} body`);
          candidateCheck = 'headers';
          for (const [key, value] of Object.entries(route.headers || {})) {
            exact(headers[key.toLowerCase()], value, `${route.id} header ${key}`);
          }
          candidateCheck = 'state';
          if (route.match) assert.notEqual(route.match(request, this.state), false, `${route.id} state mismatch`);
          candidateCheck = 'maximum';
          assert.ok(route.count < route.max, `${route.id} exceeded maximum ${route.max}`);
          candidateCheck = 'order';
          for (const id of route.after || []) {
            const prerequisite = this.routes.find((candidate) => candidate.id === id);
            assert.ok(prerequisite && prerequisite.count >= prerequisite.min, `${route.id} requires ${id}`);
          }
          selected = route;
          break;
        } catch (error) {
          rejectedCandidates.push(candidateDetail(route, candidateCheck));
          mismatches.push(`${route.id}: ${error.message}`);
        }
      }
      assert.ok(selected, mismatches.join('\n'));
      selected.count += 1;
      this.requests.push({ id: selected.id, method, path: parsedUrl.pathname });
      check = 'response';
      const response = typeof selected.response === 'function'
        ? await selected.response(request, this.state) : selected.response;
      assert.ok(response, `${selected.id} did not declare a response`);
      return { status: 200, headers: {}, ...response };
    } catch (error) {
      const failure = `${method} ${parsedUrl.pathname}: ${error.message}`;
      this.failures.push(failure);
      this.recordRejection('dispatch', check, method, check === 'response' ? [candidateDetail(selected, 'response')] : rejectedCandidates, parsedUrl.pathname);
      this.requests.push({ method, path: parsedUrl.pathname, failed: true });
      return { status: 599, json: { status: false, message: 'Fixture request contract failed' } };
    }
  }

  preflight({ url, headers }) {
    const parsed = new URL(url, 'http://fixture.invalid');
    let check = 'origin';
    const rejectedCandidates = [];
    try {
      assert.equal(headers.origin, 'http://webui.vpsadmin.test', 'Unexpected browser origin');
      check = 'allowance';
      assert.ok(this.preflights < this.preflightLimit, 'Preflight exceeded the finite declared-request allowance');
      check = 'headers';
      const requested = headers['access-control-request-method'];
      const fields = (headers['access-control-request-headers'] || '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
      assert.ok(fields.every((value) => ['content-type', 'x-haveapi-oauth2-token', 'accept-language'].includes(value)), 'Unexpected preflight header');
      check = 'route';
      const matched = this.routes.some((route) => {
        if (route.max === 0 || route.method !== requested) return false;
        check = 'route';
        if (typeof route.path === 'function' ? !route.path(parsed.pathname) : route.path !== parsed.pathname) return false;
        check = 'query';
        try { exact(queryValues(parsed), route.query === undefined ? {} : route.query, 'Preflight query'); return true; } catch (_) {
          rejectedCandidates.push(candidateDetail(route, 'query'));
          return false;
        }
      });
      check = rejectedCandidates.length ? 'query' : 'route';
      assert.ok(matched, `Preflight has no declared ${requested} ${parsed.pathname}`);
      this.preflights += 1;
      return { status: 204, headers: {
        'access-control-allow-origin': headers.origin,
        'access-control-allow-methods': requested,
        'access-control-allow-headers': fields.join(', '),
        'access-control-max-age': '600',
        vary: 'Origin',
      } };
    } catch (error) {
      this.failures.push(`OPTIONS ${parsed.pathname}: ${error.message}`);
      this.recordRejection('preflight', check, 'OPTIONS', rejectedCandidates, parsed.pathname);
      return { status: 599, json: { status: false, message: 'Fixture preflight contract failed' } };
    }
  }

  result() {
    const missing = this.routes.filter((route) => route.count < route.min)
      .map(({ id, min, max, count }) => ({ id, min, max, count }));
    return {
      scenario: this.name,
      ok: this.failures.length === 0 && missing.length === 0,
      failures: [...this.failures, ...missing.map((row) => `${row.id}: expected ${row.min}..${row.max}, received ${row.count}`)],
      missing,
      rejected: this.failures.length,
      rejectionDetails: this.rejectionDetails,
      requests: this.requests,
      counts: Object.fromEntries(this.routes.map((route) => [route.id, route.count])),
      preflights: this.preflights,
    };
  }
}

function tokenMatches(actual, expected) {
  if (typeof actual !== 'string') return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function createFixtureServer({ scenarios, controlToken }) {
  assert.ok(typeof controlToken === 'string' && controlToken.length >= 32, 'A private control token is required');
  let current = null;
  let verified = false;
  const server = http.createServer(async (req, res) => {
    let transportCheck = 'url';
    let pathname;
    const finish = (response) => {
      transportCheck = 'response';
      const headers = { 'cache-control': 'no-store', ...(response.headers || {}) };
      let body = response.body || '';
      if (Object.hasOwn(response, 'json')) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(response.json);
      }
      res.writeHead(response.status || 200, headers);
      res.end(body);
    };
    try {
      const url = new URL(req.url, 'http://fixture.invalid');
      pathname = url.pathname;
      if (url.pathname === '/__fixture/health' && req.method === 'GET') {
        return finish({ json: { ready: true } });
      }
      const chunks = [];
      let size = 0;
      transportCheck = 'read';
      for await (const chunk of req) {
        size += chunk.length;
        assert.ok(size <= 1024 * 1024, 'Fixture request exceeds one MiB');
        chunks.push(chunk);
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (url.pathname.startsWith('/__fixture/')) {
        if (!tokenMatches(req.headers['x-fixture-control'], controlToken)) return finish({ status: 403, json: { error: 'Forbidden' } });
        if (req.method === 'POST' && url.pathname === '/__fixture/begin') {
          if (current) return finish({ status: 409, json: { error: 'Verify and reset the previous scenario first' } });
          const { scenario } = JSON.parse(rawBody);
          assert.ok(Object.hasOwn(scenarios, scenario), `Unknown scenario ${scenario}`);
          current = new Scenario(scenario, await scenarios[scenario]());
          verified = false;
          return finish({ json: { scenario, fixtures: current.fixtures } });
        }
        if (req.method === 'GET' && url.pathname === '/__fixture/state') {
          return finish({ json: current ? { ...current.result(), state: current.state } : { scenario: null, ok: false } });
        }
        if (req.method === 'POST' && url.pathname === '/__fixture/verify') {
          assert.ok(current, 'No active scenario');
          const result = current.result();
          // Preserve a failed scenario's evidence before a later test resets it.
          process.stdout.write(`${JSON.stringify({ fixtureResult: { ok: result.ok, ...verificationSummary(result) } })}\n`);
          verified = true;
          return finish({ status: result.ok ? 200 : 409, json: result });
        }
        if (req.method === 'POST' && url.pathname === '/__fixture/reset') {
          // A reset cannot erase unreported mismatches or missing calls.
          if (current && !verified) return finish({ status: 409, json: { error: 'Verify the scenario before resetting it' } });
          current = null;
          verified = false;
          return finish({ json: { reset: true } });
        }
        return finish({ status: 404, json: { error: 'Unknown fixture control operation' } });
      }
      if (!current) return finish({ status: 503, json: { error: 'No active fixture scenario' } });
      verified = false;
      transportCheck = 'dispatch';
      if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
        return finish(current.preflight({ url: req.url, headers: req.headers }));
      }
      const response = await current.dispatch({ method: req.method, url: req.url, headers: req.headers, rawBody });
      transportCheck = 'response';
      if (req.headers.origin === 'http://webui.vpsadmin.test') {
        response.headers = { ...response.headers, 'access-control-allow-origin': req.headers.origin, vary: 'Origin' };
      }
      return finish(response);
    } catch (error) {
      if (current && !req.url.startsWith('/__fixture/')) {
        current.failures.push(`${req.method} ${req.url}: fixture transport rejected request`);
        current.recordRejection('transport', transportCheck, req.method, [], pathname);
        verified = false;
      }
      return finish({ status: 500, json: { error: error.message } });
    }
  });
  // Test controllers may be interrupted. Keep the pending scenario receipt
  // observable until the next explicit verify/reset instead of discarding it.
  server.fixtureState = () => (current ? current.result() : null);
  return server;
}

module.exports = { Scenario, createFixtureServer, parseBody, queryValues, verificationSummary };
