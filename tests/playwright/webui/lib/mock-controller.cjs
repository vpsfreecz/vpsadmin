const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { verificationSummary } = require('./mock-api.cjs');

const privateByteLimit = 1024 * 1024;
const privateEventLimit = 256;

// Diagnostic formatting only: these descriptors never participate in dispatch.
function descriptorPaths() {
  const paths = [];
  const visit = (description) => {
    for (const resource of Object.values(description.resources || {})) {
      for (const action of Object.values(resource.actions || {})) {
        if (typeof action.path === 'string' && /^\/v\d+\.\d+(?:\/(?:[a-z_][a-z0-9_]*|\{[a-z_]+\}))*$/.test(action.path)) {
          paths.push(action.path.slice(1).split('/'));
        }
      }
      visit(resource);
    }
  };
  for (const role of ['anonymous', 'user', 'admin']) {
    visit(JSON.parse(fs.readFileSync(path.join(__dirname, 'mock', 'metadata', `${role}.en.json`), 'utf8')).response);
  }
  return paths;
}

function privatePathname(value, templates) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 512 || !/^\/v\d+\.\d+(?:\/[^/?#\s\\]*)*$/.test(value)) {
    return { pathname: null, redacted: true };
  }
  const parts = value.slice(1).split('/');
  if (!templates.some((template) => template[0] === parts[0])) return { pathname: null, redacted: true };
  // Authentication endpoints carry opaque values even when a descriptor exists.
  if (parts.some((part) => /auth|token|password|secret|credential/i.test(part))) return { pathname: null, redacted: true };
  // Align complete descriptor shapes so a literal from another endpoint cannot
  // disguise a nonnumeric parameter. This never accepts or dispatches a call.
  let candidates = templates.filter((template) => template.length === parts.length
    && template.every((part, index) => /^\{[a-z_]+\}$/.test(part) || part === parts[index]));
  if (!candidates.length) return { pathname: null, redacted: true };
  const literals = (template) => template.filter((part) => !part.startsWith('{')).length;
  const mostLiteral = Math.max(...candidates.map(literals));
  candidates = candidates.filter((template) => literals(template) === mostLiteral);
  let redacted = false;
  const safe = parts.map((part, index) => {
    if (candidates.every((template) => template[index] === part) || /^\d+$/.test(part)) return part;
    redacted = true;
    return '[redacted]';
  }).join('/');
  return Buffer.byteLength(safe) < 512 ? { pathname: `/${safe}`, redacted } : { pathname: null, redacted: true };
}

function pathnameFingerprint(value, beginId) {
  const format = 'vpsadmin-fixture-path-v1';
  if (typeof value !== 'string' || !value.length || !value.isWellFormed()) return { format, unavailable: 'invalid' };
  if (Buffer.byteLength(value, 'utf8') > 16384) return { format, unavailable: 'oversize' };
  // Exact parsed pathname, before display formatting; the existing UUID salts
  // only this begin. NUL separators are bytes, not the two characters "\\0".
  const sha256 = crypto.createHash('sha256').update(`${format}\0${beginId}\0${value}`, 'utf8').digest('hex');
  return { format, sha256 };
}

// Keep original errors for callers, separately from the small display payload.
const teardownDetails = new WeakMap();
function teardownError(failures) {
  const details = failures.flatMap(({ phase, error }) => teardownDetails.get(error) || [{
    phase,
    errorClass: ['Error', 'AssertionError', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'AggregateError'].includes(error?.name) ? error.name : 'Error',
  }]);
  const diagnostic = { failures: details.slice(0, 3), omittedFailures: Math.max(0, details.length - 3) };
  const error = new AggregateError(failures.map((failure) => failure.error), `Mock journey verification/cleanup failed: ${JSON.stringify(diagnostic)}`);
  error.diagnostic = diagnostic;
  teardownDetails.set(error, details);
  return error;
}

class MockController {
  constructor(request) {
    this.request = request;
    this.origin = process.env.VPSADMIN_FIXTURE_CONTROL_URL || 'http://127.0.0.1:18990';
    this.headers = {
      'x-fixture-control': fs.readFileSync(process.env.VPSADMIN_FIXTURE_TOKEN_FILE, 'utf8').trim(),
    };
    this.privateReceipt = process.env.VPSADMIN_FIXTURE_PRIVATE_RECEIPT;
    this.privateBegin = null;
    this.captureFailed = false;
    if (this.privateReceipt !== undefined) {
      try {
        this.privateSuite = fs.realpathSync(path.join(__dirname, '..'));
        this.privateTemplates = descriptorPaths();
        this.privateScenarios = Object.keys(require('./mock/scenarios/index.cjs'));
      } catch (_) { this.captureFailed = true; }
    }
  }

  appendPrivate(record) {
    if (this.privateReceipt === undefined) return;
    let fd;
    try {
      if (!path.isAbsolute(this.privateReceipt) || !this.privateSuite || !this.privateTemplates) throw new Error();
      const directory = fs.lstatSync(path.dirname(this.privateReceipt));
      if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o777) !== 0o700) throw new Error();
      fd = fs.openSync(this.privateReceipt, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size > privateByteLimit) throw new Error();
      const previous = fs.readFileSync(fd, 'utf8');
      const line = `${JSON.stringify({ format: 1, ...record })}\n`;
      if (previous.split('\n').length - 1 >= privateEventLimit - 1 || stat.size + Buffer.byteLength(line) > privateByteLimit - 256) {
        const limit = '{"format":1,"kind":"capture-limit","complete":false,"omittedEvents":1}\n';
        if (!previous.includes('"kind":"capture-limit"') && stat.size + Buffer.byteLength(limit) <= privateByteLimit) fs.writeSync(fd, limit);
        throw new Error();
      }
      if (previous.includes('"kind":"capture-limit"')) throw new Error();
      fs.writeFileSync(fd, line);
      fs.fsyncSync(fd);
    } catch (_) { this.captureFailed = true; } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { this.captureFailed = true; } }
    }
  }

  captureVerification(result) {
    if (this.privateReceipt === undefined) return;
    this.privateVerified = true;
    const begun = this.privateBegin;
    const valid = begun && result?.scenario === begun.scenario && Number.isSafeInteger(result.rejected) && result.rejected >= 0
      && Array.isArray(result.rejectionDetails) && result.rejectionDetails.length === result.rejected;
    if (!valid) {
      this.captureFailed = true;
      this.appendPrivate({ kind: 'verify', ...begun, suite: this.privateSuite, complete: false, status: 'unavailable' });
      return;
    }
    let redactedPathnames = 0;
    const details = result.rejectionDetails.slice(0, 100).flatMap((row, index) => {
      const safe = verificationSummary({ rejectionDetails: [row] }).rejectionDetails[0];
      if (!safe || safe.ordinal !== index + 1) return [];
      const fingerprint = pathnameFingerprint(row.pathname, begun.begin_id);
      const formatted = privatePathname(row.pathname, this.privateTemplates || []);
      if (formatted.redacted) redactedPathnames += 1;
      return [{ ordinal: safe.ordinal, stage: safe.stage, category: safe.category, method: safe.method,
        pathname: formatted.pathname, pathname_fingerprint: fingerprint }];
    });
    const omittedRejections = result.rejected - details.length;
    const complete = !this.captureFailed && omittedRejections === 0 && redactedPathnames === 0;
    this.appendPrivate({ kind: 'verify', ...begun, suite: this.privateSuite, rejected: result.rejected,
      rejectionDetails: details, omittedRejections, redactedPathnames, complete });
    if (!complete) this.captureFailed = true;
  }

  async command(path, data) {
    const response = await this.request.post(`${this.origin}/__fixture/${path}`, { headers: this.headers, data });
    const result = await response.json();
    if (path === 'verify') {
      try { this.captureVerification(result); } catch (_) {
        this.captureFailed = true;
        this.appendPrivate({ kind: 'verify', ...this.privateBegin, suite: this.privateSuite, complete: false, status: 'unavailable' });
      }
    }
    if (!response.ok()) {
      if (path === 'verify' || path === 'reset') {
        const error = new Error(`Fixture ${path} failed`);
        if (typeof response.status === 'function') error.status = response.status();
        teardownDetails.set(error, [{ phase: path, errorClass: 'Error', ...(path === 'verify' ? verificationSummary(result) : {}) }]);
        throw error;
      }
      throw new Error(`Fixture ${path}: ${JSON.stringify(result)}`);
    }
    return result;
  }

  async begin(name) {
    const result = await this.command('begin', { scenario: name });
    if (this.privateReceipt !== undefined) {
      this.privateBegin = null;
      if (result.scenario === name && this.privateScenarios?.includes(name)) {
        this.privateBegin = { scenario: name, begin_id: crypto.randomUUID() };
        this.appendPrivate({ kind: 'begin', ...this.privateBegin, suite: this.privateSuite, complete: !this.captureFailed });
      } else { this.captureFailed = true; }
    }
    return result.fixtures;
  }

  async state() {
    const response = await this.request.get(`${this.origin}/__fixture/state`, { headers: this.headers });
    const result = await response.json();
    if (!response.ok()) throw new Error(`Fixture state: ${JSON.stringify(result)}`);
    return result;
  }

  async verify() {
    // The server durably emits even failed verification before reset. Always
    // reset after observing it so an unrelated later scenario can still run.
    let result;
    const failures = [];
    this.privateVerified = false;
    try { result = await this.command('verify'); } catch (error) { failures.push({ phase: 'verify', error }); }
    if (this.privateReceipt !== undefined && !this.privateVerified) {
      this.captureFailed = true;
      this.appendPrivate({ kind: 'verify', ...this.privateBegin, suite: this.privateSuite, complete: false, status: 'unavailable' });
    }
    try { await this.command('reset'); } catch (error) { failures.push({ phase: 'reset', error }); }
    this.privateBegin = null;
    if (this.privateReceipt !== undefined && this.captureFailed) failures.push({ phase: 'verify', error: new Error('Private fixture capture incomplete') });
    if (failures.length) throw teardownError(failures);
    return result;
  }
}

module.exports = { MockController, teardownError };
