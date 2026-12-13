const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { Scenario } = require('./mock-api.cjs');
const { renderAuthView, withSession } = require('./mock/session.cjs');
const { auth } = require('./mock/scenarios/auth.cjs');

const productRoot = process.env.VPSADMIN_WEBUI_AUTH_SOURCE_ROOT;
const viewDirectory = path.join(__dirname, 'mock/auth-views');
const productPaths = [
  ...['oauth2_config.rb', 'oauth2_authorize.erb', 'password_recovery.rb', 'password_recovery.erb', 'webauthn_register.rb', 'webauthn_register.erb']
    .map((name) => `api/lib/vpsadmin/api/authentication/${name}`),
  'api/lib/vpsadmin/api/locales/en.yml', 'api/lib/vpsadmin/api/locales/cs.yml',
];
const viewNames = [
  ...['oauth-credentials', 'oauth-invalid', 'oauth-reset', 'oauth-completed', 'recovery-request', 'recovery-invalid', 'recovery-password', 'recovery-sent']
    .flatMap((name) => ['en', 'cs'].map((language) => `${name}.${language}.html`)),
  'webauthn-register.en.html', 'recovery-landing.cs.html', 'recovery-expired.en.html',
].sort();
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// Generation owns the broader API/plugin/seed/dependency closure. This check
// validates its explicit current product inputs and every rendered HTML byte.
function assertAuthCapturesFresh(readFile = fs.readFileSync, root = productRoot) {
  assert.ok(root && path.isAbsolute(root), 'An explicit current product source root is required');
  const provenance = JSON.parse(readFile(path.join(viewDirectory, 'provenance.json')));
  assert.equal(provenance.format, 2, 'Invalid generated auth provenance');
  assert.match(provenance.source_id, /^[a-f0-9]{64}$/);
  assert.deepEqual(provenance.roles, { anonymous: null, user: 1, admin: 99 });
  assert.ok(provenance.loaded_plugins.length > 0);
  assert.ok(provenance.dependencies.gems.haveapi);
  assert.ok(provenance.profile_source_sha256['api/spec/spec_helper.rb']);
  const matches = (file, digest) => {
    assert.match(digest, /^[a-f0-9]{64}$/, `Malformed generated digest: ${file}`);
    assert.equal(hash(readFile(file)), digest, `Generated auth input changed: ${file}; rebuild webui-prepared-suite`);
  };
  assert.deepEqual(Object.keys(provenance.source_sha256).sort(), [...productPaths].sort());
  assert.deepEqual(Object.keys(provenance.view_sha256).sort(), viewNames);
  for (const name of productPaths) matches(path.join(root, name), provenance.source_sha256[name]);
  for (const name of viewNames) matches(path.join(viewDirectory, name), provenance.view_sha256[name]);
  return { sources: productPaths.length, views: viewNames.length };
}

function changedFile(file, change) {
  return (name) => name === file ? change(fs.readFileSync(name)) : fs.readFileSync(name);
}

test('generated auth views match current product sources and locales', () => {
  assert.deepEqual(assertAuthCapturesFresh(), { sources: 8, views: 19 });
  assert.deepEqual(fs.readdirSync(viewDirectory).sort(), ['provenance.json', ...viewNames].sort());
});

test('auth provenance rejects missing root, incomplete manifests and changed current bytes', () => {
  // Pure negative seam: these are synthetic test bytes, never fallback views.
  const root = '/current-product';
  const files = new Map([
    ...productPaths.map((name) => [path.join(root, name), Buffer.from(`source ${name}`)]),
    ...viewNames.map((name) => [path.join(viewDirectory, name), Buffer.from(`view ${name}`)]),
  ]);
  const manifestPath = path.join(viewDirectory, 'provenance.json');
  const provenance = {
    format: 2, source_id: 'a'.repeat(64), roles: { anonymous: null, user: 1, admin: 99 },
    loaded_plugins: ['payments'], dependencies: { gems: { haveapi: 'test' } },
    profile_source_sha256: { 'api/spec/spec_helper.rb': 'a'.repeat(64) },
    source_sha256: Object.fromEntries(productPaths.map((name) => [name, hash(files.get(path.join(root, name)))])),
    view_sha256: Object.fromEntries(viewNames.map((name) => [name, hash(files.get(path.join(viewDirectory, name)))])),
  };
  files.set(manifestPath, JSON.stringify(provenance));
  const read = (name) => { assert.ok(files.has(name), `Missing generated input: ${name}`); return files.get(name); };
  assert.deepEqual(assertAuthCapturesFresh(read, root), { sources: 8, views: 19 });
  assert.throws(() => assertAuthCapturesFresh(read, ''), /explicit current product/);
  for (const [name, bytes] of [...files]) {
    files.delete(name);
    assert.throws(() => assertAuthCapturesFresh(read, root));
    files.set(name, Buffer.from('changed'));
    assert.throws(() => assertAuthCapturesFresh(read, root));
    files.set(name, bytes);
  }
  for (const invalid of [ {}, { ...provenance, view_sha256: {} }, { ...provenance, source_sha256: {} },
    { ...provenance, source_id: 'invalid' }, { ...provenance, format: 1 } ]) {
    files.set(manifestPath, JSON.stringify(invalid));
    assert.throws(() => assertAuthCapturesFresh(read, root));
  }
});

test('auth freshness rejects drift or removal of each generated source and view', () => {
  for (const file of [...productPaths.map((name) => path.join(productRoot, name)), ...viewNames.map((name) => path.join(viewDirectory, name))]) {
    assert.throws(() => assertAuthCapturesFresh(changedFile(file, (bytes) => Buffer.concat([bytes, Buffer.from('changed')]))), /Generated auth input changed/, file);
    assert.throws(() => assertAuthCapturesFresh(changedFile(file, () => { throw new Error('missing current input'); })), /missing current input/, file);
  }
});

function recoveryRequests() {
  return [
    { get: 'auth.recovery-request', post: 'auth.recovery-submit', view: 'recovery-request', language: 'en',
      url: '/oauth2/password-reset?client_id=vpsadmin-webui-test&ui_locales=en&identifier=fixture-admin',
      fields: { identifier: 'unknown-default-123@example.test' } },
    { get: 'auth.recovery-password', post: 'auth.recovery-expired', view: 'recovery-password', language: 'en',
      url: '/oauth2/password-reset/password?client_id=vpsadmin-webui-test&ui_locales=en',
      fields: { new_password: 'new-password-one', repeat_new_password: 'new-password-one', sign_out_all: '1' },
      headers: { cookie: 'vpsadmin_password_recovery=fixture-recovery-form' } },
    { get: 'auth.recovery-link', post: 'auth.recovery-link-rejected', view: 'recovery-landing', language: 'cs',
      url: '/oauth2/password-reset/continue?client_id=vpsadmin-webui-test&ui_locales=cs', fields: { token: 'invalid-token' } },
  ].map((entry) => {
    const html = renderAuthView(entry.view, entry.language, { CSRF: 'fixture-recovery-csrf' });
    const form = html.match(/<form\b[^>]*action="([^"]+)"[^>]*method="post"[^>]*>([\s\S]*?)<\/form>/);
    assert.ok(form, `Missing generated recovery form: ${entry.view}`);
    const hidden = [...form[2].matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"[^>]*>/g)];
    assert.equal(hidden.filter((input) => input[1] === 'theme').length, 1);
    assert.match(form[2], /name="theme" value="auto" data-appearance-field/);
    return { ...entry, action: form[1].replaceAll('&amp;', '&'),
      body: { ...Object.fromEntries(hidden.map((input) => [input[1], input[2]])), ...entry.fields } };
  });
}

test('generated OAuth recovery links accept empty or populated scalar identifiers', async () => {
  const definition = auth();
  const route = definition.routes.find((candidate) => candidate.id === 'auth.recovery-request');
  for (const [view, user] of [['oauth-credentials', ''], ['oauth-completed', ''], ['oauth-invalid', definition.fixtures.admin.username]]) {
    const html = renderAuthView(view, 'en', { USER: user });
    const link = html.match(/<a data-appearance-link href="([^"]+)">Forgot your password\?<\/a>/);
    assert.ok(link, `Missing generated recovery link: ${view}`);
    const url = new URL(link[1].replaceAll('&amp;', '&'), 'http://auth.vpsadmin.test');
    assert.equal(url.searchParams.get('identifier'), user);
    url.searchParams.set('theme', 'auto');
    const scenario = new Scenario('recovery-link', { routes: [route] });
    const response = await scenario.dispatch({ method: 'GET', url: url.href });
    assert.equal(response.status, 200);
    assert.match(response.body, /Reset your password/);
    assert.equal(scenario.result().rejected, 0);
    assert.equal(scenario.result().counts[route.id], 1);
  }
  for (const suffix of ['identifier=other', 'identifier=&identifier=', 'identifier=fixture-admin&identifier=fixture-admin', 'identifier[]=', 'unexpected=1']) {
    const scenario = new Scenario('recovery-link', { routes: [route] });
    assert.equal((await scenario.dispatch({ method: 'GET', url: `/oauth2/password-reset?client_id=vpsadmin-webui-test&ui_locales=en&theme=auto&${suffix}` })).status, 599);
    assert.equal(scenario.result().counts[route.id], 0);
  }
});

test('recovery fixtures accept the generated forms and only bounded scalar themes', async () => {
  const definition = auth();
  for (const entry of recoveryRequests()) {
    const get = definition.routes.find((route) => route.id === entry.get);
    const post = definition.routes.find((route) => route.id === entry.post);
    const dispatch = async (route, url, body, headers = entry.headers || {}) => {
      const scenario = new Scenario('recovery', { routes: [route] });
      const response = await scenario.dispatch({ method: route.method, url, headers,
        rawBody: body === undefined ? '' : new URLSearchParams(body).toString() });
      assert.equal(scenario.result().rejected, response.status === 599 ? 1 : 0);
      assert.equal(scenario.result().counts[route.id], response.status === 599 ? 0 : 1);
      return response;
    };
    assert.equal((await dispatch(get, entry.url)).status, 200);
    for (const theme of ['auto', 'light', 'dark']) {
      assert.equal((await dispatch(get, `${entry.url}&theme=${theme}`)).status, 200);
      const response = await dispatch(post, entry.action, { ...entry.body, theme }, { 'content-type': 'application/x-www-form-urlencoded' });
      assert.equal(response.status, entry.post === 'auth.recovery-expired' ? 400 : 200);
    }
    for (const suffix of ['theme=', 'theme=invalid', 'theme=auto&theme=dark', 'theme[]=auto',
      'unexpected=1', 'client_id=foreign', 'ui_locales=invalid']) {
      assert.equal((await dispatch(get, `${entry.url}&${suffix}`)).status, 599, `${entry.get}: ${suffix}`);
    }
    for (const theme of [undefined, '', 'invalid', null, false, ['auto'], { value: 'auto' }]) {
      const body = { ...entry.body, theme };
      if (theme === undefined) delete body.theme;
      const scenario = new Scenario('recovery', { routes: [post] });
      assert.equal((await scenario.dispatch({ method: 'POST', url: entry.action,
        headers: { 'content-type': 'application/json' }, rawBody: JSON.stringify(body) })).status, 599);
    }
    for (const key of Object.keys(entry.body)) {
      const body = { ...entry.body };
      delete body[key];
      assert.equal((await dispatch(post, entry.action, body, { 'content-type': 'application/x-www-form-urlencoded' })).status, 599, `${entry.post}: missing ${key}`);
    }
    const encoded = new URLSearchParams(entry.body);
    for (const extra of ['theme=dark', 'theme[]=auto', 'unexpected=1']) {
      const scenario = new Scenario('recovery', { routes: [post] });
      assert.equal((await scenario.dispatch({ method: 'POST', url: entry.action,
        headers: { 'content-type': 'application/x-www-form-urlencoded' }, rawBody: `${encoded}&${extra}` })).status, 599);
    }
    for (const key of Object.keys(entry.body).filter((key) => key !== 'theme')) {
      assert.equal((await dispatch(post, entry.action, { ...entry.body, [key]: key === 'csrf_token' ? '' : 'wrong' }, { 'content-type': 'application/x-www-form-urlencoded' })).status, 599, `${entry.post}: changed ${key}`);
      const scenario = new Scenario('recovery', { routes: [post] });
      assert.equal((await scenario.dispatch({ method: 'POST', url: entry.action,
        headers: { 'content-type': 'application/x-www-form-urlencoded' }, rawBody: `${encoded}&${key}=${entry.body[key]}` })).status, 599, `${entry.post}: duplicate ${key}`);
    }
    for (const suffix of ['?unexpected=1', '&theme=auto', '&client_id=foreign']) {
      const url = `${entry.action}${entry.action.includes('?') ? suffix.replace('?', '&') : suffix.replace('&', '?')}`;
      assert.equal((await dispatch(post, url, entry.body, { 'content-type': 'application/x-www-form-urlencoded' })).status, 599);
    }
  }
});

test('auth journey preserves actual rendered forms/JS and finite session/recovery hand-offs', async () => {
  const definition = auth();
  const scenario = new Scenario('auth', withSession(definition));
  const call = async (method, url, body, headers = {}) => {
    const response = await scenario.dispatch({ method, url, rawBody: body === undefined ? '' : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
    assert.notEqual(response.status, 599, scenario.result().failures.join('\n'));
    return response;
  };
  await call('OPTIONS', '/v7.0/');
  await call('GET', '/v7.0/system_configs');
  const query = { client_id: 'vpsadmin-webui-test', redirect_uri: 'http://webui.vpsadmin.test/?page=login&action=callback', response_type: 'code', scope: 'all', state: 'a'.repeat(32), code_challenge: 'b'.repeat(43), code_challenge_method: 'S256' };
  const completed = await call('GET', `/_auth/oauth2/authorize?${new URLSearchParams(query)}`, undefined, { cookie: 'vpsadmin_password_recovery_completed=fixture-recovery-completed' });
  assert.match(completed.body, /Password changed\./);
  assert.equal(completed.headers['set-cookie'].length, 2);
  const invalid = await call('POST', '/_auth/oauth2/authorize', { ...query, user: definition.fixtures.admin.username, password: 'wrong-password' });
  assert.match(invalid.body, /invalid user or password/);
  const reset = await call('POST', '/_auth/oauth2/authorize', { ...query, user: definition.fixtures.requiredPasswordReset.username, password: definition.fixtures.requiredPasswordReset.password });
  assert.match(reset.body, /value="fixture-password-reset"/);
  assert.equal(/OpenStruct|\$2a\$/.test(reset.body), false, 'Synthetic render context was not replaced by the scenario hand-off');
  const cancelled = await call('POST', '/_auth/oauth2/authorize', {
    ...query, ui_locales: 'en', theme: 'auto', auth_token: 'fixture-required-reset', webauthn: '0',
    new_password1: '', new_password2: '', cancel: 'Cancel',
  });
  assert.equal(cancelled.status, 302);
  const callback = new URL(query.redirect_uri);
  callback.searchParams.set('error', 'access_denied');
  callback.searchParams.set('state', query.state);
  assert.equal(cancelled.headers.location, callback.href);
  for (const suffix of ['', '?client_id=vpsadmin-webui-test&ui_locales=en&theme=auto', '?identifier=fixture-admin&theme=dark']) {
    const page = await call('GET', `/oauth2/password-reset${suffix}`);
    assert.match(page.body, /Reset your password/);
    if (suffix.includes('identifier')) assert.match(page.body, /value="fixture-admin"/);
  }
  await call('POST', '/oauth2/password-reset', { identifier: 'unknown-default-123@example.test', csrf_token: 'fixture-csrf', client_id: 'vpsadmin-webui-test', ui_locales: 'en', theme: 'auto' });
  await call('GET', '/oauth2/password-reset/password', undefined, { cookie: 'vpsadmin_password_recovery=fixture-recovery-form' });
  await call('GET', '/oauth2/password-reset/password?client_id=vpsadmin-webui-test&ui_locales=en&theme=light', undefined, { cookie: 'vpsadmin_password_recovery=fixture-recovery-form' });
  const expired = await call('POST', '/oauth2/password-reset/password?client_id=vpsadmin-webui-test&ui_locales=en', { csrf_token: 'fixture-recovery-csrf', new_password: 'new-password-one', repeat_new_password: 'new-password-one', sign_out_all: '1', theme: 'auto' });
  assert.equal(expired.status, 400);
  assert.match(expired.body, /This password recovery session is no longer valid/);
  const landing = await call('GET', '/oauth2/password-reset/continue?client_id=vpsadmin-webui-test&ui_locales=cs&theme=auto');
  assert.match(landing.body, /window.location.hash.slice\(1\)/);
  await call('POST', '/oauth2/password-reset/continue?client_id=vpsadmin-webui-test&ui_locales=cs', { token: 'invalid-token', csrf_token: 'fixture-csrf', theme: 'auto' });
  for (let count = 0; count < 2; count += 1) {
    await call('GET', '/v7.0/cluster/public_stats');
    await call('GET', '/v7.0/nodes/public_status');
  }
  await call('GET', '/v7.0/news_logs');
  await call('GET', '/v7.0/languages');
  await call('GET', '/v7.0/users/2');
  await call('GET', '/v7.0/users/2/mail_role_recipients');
  await call('GET', '/v7.0/vpses?vps[user]=2&vps[limit]=0&_meta[count]=true');
  await call('GET', '/v7.0/users/2/totp_devices?totp_device[enabled]=true&totp_device[limit]=0&_meta[count]=true', undefined, { authorization: 'Bearer fixture-access-1' });
  await call('GET', '/v7.0/users/2/webauthn_credentials?webauthn_credential[enabled]=true&webauthn_credential[limit]=0&_meta[count]=true', undefined, { authorization: 'Bearer fixture-access-1' });
  await call('POST', '/v7.0/user_sessions', { user_session: { user: 2, label: 'webui(context switch)', token_lifetime: 'renewable_auto', token_interval: 1200 } }, { authorization: 'Bearer fixture-access-1' });
  await call('POST', '/_auth/token/tokens/revoke', {}, { 'x-haveapi-auth-token': 'fixture-borrowed-2' });
  await call('PUT', '/v7.0/users/2', { user: { language: 2 } });
  await call('PUT', '/v7.0/users/2', { user: { language: 1 } });
  assert.equal(scenario.result().ok, true, JSON.stringify(scenario.result()));
});
