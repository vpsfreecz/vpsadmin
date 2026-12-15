const assert = require('node:assert/strict');
const { accounts, apiUser } = require('../accounts.cjs');
const { ok, failure, resourceRow } = require('../http.cjs');

const stamp = '2026-11-01T12:00:00Z';
const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICdl1OmUwRKSkYjismjOiW46qAeMkIFwYfKNNSUaIbC6 webui-users-self-service@test';

// Validators describe the finite form submissions below. They do not perform
// resource lookup, permission evaluation, TOTP verification or CRUD dispatch.
function payload(namespace, expected) {
  return (body) => {
    assert.deepEqual(Object.keys(body || {}), [namespace]);
    const fields = body[namespace];
    assert.deepEqual(Object.keys(fields).sort(), Object.keys(expected).sort());
    for (const [name, value] of Object.entries(expected)) {
      if (typeof value === 'function') assert.notEqual(value(fields[name]), false, name);
      else if (typeof value === 'boolean') assert.ok([value, String(value), value ? '1' : '0'].includes(fields[name]), name);
      else assert.equal(String(fields[name] ?? ''), String(value ?? ''), name);
    }
    return true;
  };
}

function query(namespace, fields = {}) {
  return (values) => {
    const allowed = new Set(Object.keys(fields).map((name) => `${namespace}[${name}]`));
    for (const [name, value] of Object.entries(values)) {
      assert.ok(allowed.has(name), `unexpected query ${name}`);
      const expected = fields[name.slice(namespace.length + 1, -1)];
      if (typeof expected === 'function') assert.notEqual(expected(value), false);
      else assert.equal(String(value), String(expected));
    }
    return true;
  };
}

function usersSelfService() {
  const base = accounts();
  const timeZoneTip = Object.fromEntries([['set', 21], ['dismiss', 22], ['utc', 23]].map(([name, id]) => [name, {
    id, username: `fixture-time-zone-${name}`, password: `fixture-time-zone-${name}-password`, level: 1, profile: 'user',
  }]));
  const secondary = { id: 3, username: 'fixture-secondary-user', password: 'fixture-secondary-password', level: 1, profile: 'user' };
  const fixtures = {
    ...base, users: { secondary }, timeZoneTip,
  };
  fixtures.user.publicKey = { id: 201, label: 'Webui Seed Public Key' };
  fixtures.user.selfService = {
    paymentInstructions: 'Fixture payment instructions for the signed-in member.',
    userSession: { id: 301, label: 'Webui Self-Service Session', editedLabel: 'Webui Self-Service Session Edited' },
    knownDevice: { id: 302, ip: '203.0.113.32', ptr: 'self-service.example.test' },
    webauthnCredential: { id: 303, label: 'Webui Self-Service Passkey', editedLabel: 'Webui Self-Service Passkey Edited' },
  };
  const identities = [fixtures.user, ...Object.values(timeZoneTip)];
  const userRows = Object.fromEntries(identities.map((account) => [account.id, apiUser(account, {
    created_at: stamp, last_activity_at: stamp, full_name: account.username,
    address: 'Fixture member address', info: '', object_state: 'active',
    expiration_date: null, paid_until: '2099-01-01T00:00:00Z', monthly_payment: 100,
    mailer_enabled: true, password_reset: false, lockout: false, time_zone: null,
    enable_basic_auth: true, enable_token_auth: true, enable_oauth2_auth: true,
    enable_single_sign_on: true, enable_new_login_notification: true,
    enable_multi_factor_auth: false, preferred_logout_all: false,
  })]));
  const state = {
    userRows, password: fixtures.user.password, passwordChanges: [], publicKeyAdded: null,
    sessionClosed: false, sessionLabel: fixtures.user.selfService.userSession.label,
    knownDeviceDeleted: false, token: null, tips: {},
    credential: resourceRow(303, { label: fixtures.user.selfService.webauthnCredential.label, enabled: true, created_at: stamp, updated_at: stamp, use_count: 0, last_use_at: null }, [2, 303]),
    totp: null,
  };
  const routes = [];
  const read = (id, path, response, options = {}) => routes.push({
    id, method: 'GET', path, min: 1, max: 120, response: (req) => ({ json: response(req) }), ...options,
  });
  const write = (id, method, path, namespace, expected, response, options = {}) => routes.push({
    id, method, path, headers: { authorization: 'Bearer fixture-access-2' }, body: payload(namespace, expected), min: 1, max: 1,
    response: (request) => ({ json: response(request.body[namespace]) }), ...options,
  });
  for (const account of identities) {
    read(`member-${account.id}`, `/v7.0/users/${account.id}`, () => ok({ user: userRows[account.id] }, { path_params: [account.id] }), { min: account.id === 2 ? 1 : 0 });
    read(`roles-${account.id}`, `/v7.0/users/${account.id}/mail_role_recipients`, () => ok({ mail_role_recipients: [
      resourceRow('account', { label: 'Account notifications', description: 'Member notifications', to: '' }, [account.id, 'account']),
    ] }), { min: account.id === 2 ? 1 : 0 });
  }
  const update = (id, userId, fields, options = {}) => write(id, 'PUT', `/v7.0/users/${userId}`, 'user', fields, (submitted) => {
    // Update only fields of this declared form step, keeping the very same row
    // object read by the shared PHP current/touch boundary.
    for (const name of Object.keys(fields)) {
      if (!['password', 'new_password', 'logout_sessions'].includes(name)) {
        const value = submitted[name];
        if (name === 'language') userRows[userId].language = resourceRow(1, { code: 'en', label: 'English' });
        else userRows[userId][name] = typeof fields[name] === 'boolean' ? [true, 'true', '1'].includes(value) : value;
      }
    }
    return ok({ user: userRows[userId] }, { path_params: [userId] });
  }, options);
  read('languages', '/v7.0/languages', () => ok({ languages: [resourceRow(1, { code: 'en', label: 'English' }), resourceRow(2, { code: 'cs', label: 'Czech' })] }));
  read('other-member-resources-denied', '/v7.0/users/3/cluster_resources', () => failure('Access denied'), { query: (values) => { assert.deepEqual(values, { '_meta[includes]': 'environment,cluster_resource' }); return true; } });
  read('member-vps-count', '/v7.0/vpses', () => ok({ vpses: [] }, { total_count: 0 }), { query: (values) => { assert.deepEqual(values, { 'vps[user]': '2', 'vps[limit]': '0', '_meta[count]': 'true' }); return true; } });
  update('browser-time-zone', 21, { time_zone: 'Europe/Prague' }, { headers: { 'x-haveapi-oauth2-token': 'fixture-access-21' } });
  const ordinarySettings = { mailer_enabled: true, language: 1, time_zone: '' };
  const mixedSettings = { ...ordinarySettings, time_zone: 'UTC' };
  write('member-theme-rejected', 'PUT', '/v7.0/users/2', 'user', mixedSettings,
    () => failure('Fixture member update rejection', { time_zone: ['Fixture member time zone rejected'] }));
  update('member-theme-confirmed', 2, mixedSettings, { after: ['member-theme-rejected'] });
  update('member-stale-theme-settings', 2, ordinarySettings, { after: ['theme-save'] });
  update('member-settings', 2, ordinarySettings, { after: ['member-stale-theme-settings'] });
  update('authentication-off', 2, { enable_basic_auth: false, enable_token_auth: false, enable_new_login_notification: false });
  update('authentication-on', 2, { enable_basic_auth: true, enable_token_auth: true, enable_new_login_notification: true }, { after: ['authentication-off'] });
  update('session-control-off', 2, { enable_single_sign_on: false, preferred_session_length: 300, preferred_logout_all: true });
  update('session-control-on', 2, { enable_single_sign_on: true, preferred_session_length: 1200, preferred_logout_all: false }, { after: ['session-control-off'] });
  update('mfa-on', 2, { enable_multi_factor_auth: true });
  update('mfa-off', 2, { enable_multi_factor_auth: false }, { after: ['mfa-on'] });
  const passwordStep = (id, restoring) => write(id, 'PUT', '/v7.0/users/2', 'user', {
    password: (value) => value === state.password,
    new_password: (value) => restoring ? value === fixtures.user.password : /^webuiUserPassword2[a-z0-9]+$/.test(value),
    logout_sessions: false,
  }, (fields) => {
    state.password = fields.new_password;
    state.passwordChanges.unshift(resourceRow(restoring ? 502 : 501, {
      id: restoring ? 502 : 501, created_at: stamp, source: 'authenticated', user_session_id: 301,
      user_session_owned_by_user: true, client_ip_addr: '203.0.113.32',
      client_ip_ptr: 'self-service.example.test', user_agent: 'webui-playwright-self-service',
    }));
    return ok({ user: userRows[2] }, { path_params: [2] });
  }, restoring ? { after: ['password-temporary'] } : {});
  passwordStep('password-temporary', false);
  passwordStep('password-restored', true);
  read('password-changes', '/v7.0/password_change_logs', () => ok({ password_change_logs: state.passwordChanges }, { total_count: state.passwordChanges.length }), {
    query: query('password_change_log', { user: 2, limit: 25 }), after: ['password-restored'],
  });
  const legacyTheme = resourceRow(450, {
    namespace: 'ui', key: 'settings', user: userRows[2], value: '{"theme":"dark"}', created_at: stamp, updated_at: stamp,
  }, ['ui', 'settings']);
  for (const { id } of identities) {
    read(`account-theme-${id}`, '/v7.0/webui_user_settings', () => {
      if (id === timeZoneTip.utc.id) return failure('Fixture theme read unavailable');
      const rows = id === 2 ? [legacyTheme, ...(state.accountTheme ? [state.accountTheme] : [])] : [];
      return ok({ webui_user_settings: rows });
    }, {
      headers: { authorization: `Bearer fixture-access-${id}` },
      query: { 'webui_user_setting[namespace]': 'ui', 'webui_user_setting[limit]': '64' },
      max: id === 2 ? 120 : 8,
    });
  }
  write('theme-save-rejected', 'PUT', '/v7.0/webui_user_settings/ui/theme', 'webui_user_setting', { value: (value) => value === 'light' },
    () => failure('Fixture theme rejection'), { after: ['member-theme-confirmed'] });
  write('theme-save', 'PUT', '/v7.0/webui_user_settings/ui/theme', 'webui_user_setting', { value: (value) => value === 'light' },
    ({ value }) => {
      state.accountTheme = resourceRow(451, {
        namespace: 'ui', key: 'theme', user: userRows[2], value, created_at: stamp, updated_at: stamp,
      }, ['ui', 'theme']);
      return ok({ webui_user_setting: state.accountTheme }, { path_params: ['ui', 'theme'] });
    }, { after: ['theme-save-rejected'] });
  read('tip-settings', '/v7.0/webui_user_settings', (req) => ok({ webui_user_settings: Object.values(state.tips).filter((row) => row.user.id === Number(req.headers.authorization?.replace('Bearer fixture-access-', '') || req.headers['x-haveapi-oauth2-token']?.replace('fixture-access-', ''))) }), { query: { 'webui_user_setting[namespace]': 'tips', 'webui_user_setting[limit]': '1000' } });
  for (const [id, action] of [[21, 'use_browser_time_zone'], [22, 'dismiss']]) {
    write(`tip-${id}`, 'PUT', '/v7.0/webui_user_settings/tips/time_zone_settings_v1', 'webui_user_setting', { value: (value) => {
      assert.deepEqual(Object.keys(value).sort(), ['action', 'browser_time_zone', 'dismissed_at', 'server_time_zone']);
      assert.equal(value.action, action); assert.equal(value.browser_time_zone, 'Europe/Prague'); assert.equal(value.server_time_zone, 'UTC'); assert.match(value.dismissed_at, /^20\d{2}-/); return true;
    } }, (fields) => {
      state.tips[id] = resourceRow(id, { namespace: 'tips', key: 'time_zone_settings_v1', user: userRows[id], value: fields.value, created_at: stamp, updated_at: stamp }, ['tips', 'time_zone_settings_v1']);
      return ok({ webui_user_setting: state.tips[id] }, { path_params: ['tips', 'time_zone_settings_v1'] });
    }, { headers: { 'x-haveapi-oauth2-token': `fixture-access-${id}` } });
  }
  write('public-key-rejected', 'POST', '/v7.0/users/2/public_keys', 'public_key', { label: 'Webui Self-Service Key Rejected', key, auto_add: true }, () => failure('Fixture key rejection', { key: ['Fixture key rejected'] }));
  const seededKey = resourceRow(201, { label: fixtures.user.publicKey.label, key, auto_add: false, comment: '', fingerprint: 'SHA256:fixture-seed', created_at: stamp, updated_at: stamp }, [2, 201]);
  read('public-keys', '/v7.0/users/2/public_keys', () => ok({ public_keys: [seededKey, ...(state.publicKeyAdded ? [state.publicKeyAdded] : [])] }));
  write('public-key-add', 'POST', '/v7.0/users/2/public_keys', 'public_key', { label: 'Webui Self-Service Key', key, auto_add: true }, (fields) => {
    state.publicKeyAdded = resourceRow(202, { ...seededKey, ...fields, id: 202 }, [2, 202]);
    return ok({ public_key: state.publicKeyAdded }, { path_params: [2, 202] });
  });
  read('public-key-show', '/v7.0/users/2/public_keys/202', () => ok({ public_key: state.publicKeyAdded }, { path_params: [2, 202] }), { after: ['public-key-add'] });
  write('public-key-edit', 'PUT', '/v7.0/users/2/public_keys/202', 'public_key', { label: 'Webui Self-Service Key Edited', key, auto_add: false }, (fields) => {
    Object.assign(state.publicKeyAdded, fields);
    return ok({ public_key: state.publicKeyAdded }, { path_params: [2, 202] });
  }, { after: ['public-key-add'] });
  routes.push({ id: 'public-key-delete', method: 'DELETE', headers: { authorization: 'Bearer fixture-access-2' }, body: {}, path: '/v7.0/users/2/public_keys/202', min: 1, max: 1, after: ['public-key-edit'], response: () => { state.publicKeyAdded = null; return { json: ok({}) }; } });
  const session = () => resourceRow(301, { label: state.sessionLabel, user: userRows[2], admin: null, auth_type: 'token', token_fragment: 'fixture', client_ip_addr: '203.0.113.32', client_ip_ptr: 'self-service.example.test', api_ip_addr: '127.0.0.1', api_ip_ptr: 'localhost', user_agent: 'webui-playwright-self-service', client_version: 'webui-playwright-self-service', created_at: stamp, last_request_at: stamp, request_count: 1, token_lifetime: 3600, token_interval: 60, closed_at: state.sessionClosed ? stamp : null, scope: [] });
  read('session-show', '/v7.0/user_sessions/301', () => ok({ user_session: session() }, { path_params: [301] }));
  read('session-list', '/v7.0/user_sessions', () => ok({ user_sessions: [session()] }, { total_count: 1 }), { min: 0, query: query('user_session', { user: 2, limit: 25, state: (value) => ['open', 'closed', 'all'].includes(value) }) });
  write('session-edit', 'PUT', '/v7.0/user_sessions/301', 'user_session', { label: fixtures.user.selfService.userSession.editedLabel }, (fields) => { state.sessionLabel = fields.label; return ok({ user_session: session() }, { path_params: [301] }); });
  routes.push({ id: 'session-close', method: 'POST', headers: { authorization: 'Bearer fixture-access-2' }, body: {}, path: '/v7.0/user_sessions/301', min: 1, max: 1, after: ['session-edit'], response: () => { state.sessionClosed = true; return { json: ok({ user_session: {} }) }; } });
  const device = resourceRow(302, { client_ip_addr: '203.0.113.32', client_ip_ptr: 'self-service.example.test', api_ip_addr: '127.0.0.1', api_ip_ptr: 'localhost', user_agent: 'webui-playwright-self-service', created_at: stamp, updated_at: stamp, last_seen_at: stamp, skip_multi_factor_auth_until: null }, [2, 302]);
  read('known-devices', '/v7.0/users/2/known_devices', () => ok({ known_devices: state.knownDeviceDeleted ? [] : [device] }, { total_count: state.knownDeviceDeleted ? 0 : 1 }), { query: query('known_device', { limit: 5 }) });
  read('known-device-show', '/v7.0/users/2/known_devices/302', () => ok({ known_device: device }, { path_params: [2, 302] }), { min: 0 });
  routes.push({ id: 'known-device-delete', method: 'DELETE', headers: { authorization: 'Bearer fixture-access-2' }, body: {}, path: '/v7.0/users/2/known_devices/302', min: 1, max: 1, response: () => { state.knownDeviceDeleted = true; return { json: ok({}) }; } });
  read('template-recipients', '/v7.0/users/2/mail_template_recipients', () => ok({ mail_template_recipients: [resourceRow('user_create', { label: 'Account created', description: 'Account notice', to: '', enabled: true }, [2, 'user_create'])] }));
  write('template-recipient-save', 'PUT', '/v7.0/users/2/mail_template_recipients/user_create', 'mail_template_recipient', { to: '', enabled: true }, () => ok({ mail_template_recipient: resourceRow('user_create', { to: '', enabled: true }, [2, 'user_create']) }, { path_params: [2, 'user_create'] }));
  read('payment-instructions', '/v7.0/users/2/get_payment_instructions', () => ok({ user: { instructions: fixtures.user.selfService.paymentInstructions } }, { path_params: [2] }));
  read('metrics-list', '/v7.0/metrics_access_tokens', () => ok({ metrics_access_tokens: state.token ? [state.token] : [] }), { query: query('metrics_access_token', { user: 2 }) });
  write('metrics-create', 'POST', '/v7.0/metrics_access_tokens', 'metrics_access_token', { user: 2, metric_prefix: 'webui_self_service' }, () => {
    state.token = resourceRow(401, { user: userRows[2], access_token: 'fixture-self-service-metrics-token', metric_prefix: 'webui_self_service', use_count: 0, last_use: null, created_at: stamp, updated_at: stamp });
    return ok({ metrics_access_token: state.token }, { path_params: [401] });
  });
  read('metrics-show', '/v7.0/metrics_access_tokens/401', () => ok({ metrics_access_token: state.token }, { path_params: [401] }), { after: ['metrics-create'] });
  routes.push({ id: 'metrics-delete', method: 'DELETE', headers: { authorization: 'Bearer fixture-access-2' }, body: {}, path: '/v7.0/metrics_access_tokens/401', min: 1, max: 1, after: ['metrics-create'], response: () => { state.token = null; return { json: ok({}) }; } });
  const countQuery = (namespace) => ({ [`${namespace}[enabled]`]: 'true', [`${namespace}[limit]`]: '0', '_meta[count]': 'true' });
  const listOrCount = (namespace) => (values) => {
    if (Object.keys(values).length) assert.deepEqual(values, countQuery(namespace));
    return true;
  };
  read('passkeys', '/v7.0/users/2/webauthn_credentials', (req) => req.query['_meta[count]']
    ? ok({ webauthn_credentials: [] }, { total_count: state.credential?.enabled === true ? 1 : 0 })
    : ok({ webauthn_credentials: state.credential ? [state.credential] : [] }),
  { headers: { authorization: 'Bearer fixture-access-2' }, query: listOrCount('webauthn_credential') });
  read('passkey-show', '/v7.0/users/2/webauthn_credentials/303', () => ok({ webauthn_credential: state.credential }, { path_params: [2, 303] }));
  for (const [id, fields, after] of [
    ['passkey-edit', { label: fixtures.user.selfService.webauthnCredential.editedLabel }, []],
    ['passkey-disable', { enabled: false }, ['passkey-edit']],
    ['passkey-enable', { enabled: true }, ['passkey-disable']],
  ]) write(id, 'PUT', '/v7.0/users/2/webauthn_credentials/303', 'webauthn_credential', fields, (values) => { Object.assign(state.credential, values); return ok({ webauthn_credential: state.credential }, { path_params: [2, 303] }); }, { after });
  routes.push({ id: 'passkey-delete', method: 'DELETE', headers: { authorization: 'Bearer fixture-access-2' }, body: {}, path: '/v7.0/users/2/webauthn_credentials/303', min: 1, max: 1, after: ['passkey-enable'], response: () => { state.credential = null; return { json: ok({}) }; } });
  read('totp-list', '/v7.0/users/2/totp_devices', (req) => req.query['_meta[count]']
    ? ok({ totp_devices: [] }, { total_count: state.totp?.enabled === true ? 1 : 0 })
    : ok({ totp_devices: state.totp ? [state.totp] : [] }),
  { headers: { authorization: 'Bearer fixture-access-2' }, query: listOrCount('totp_device') });
  for (const account of Object.values(timeZoneTip)) {
    for (const [namespace, collection] of [['totp_device', 'totp_devices'], ['webauthn_credential', 'webauthn_credentials']]) {
      read(`profile-${account.id}-${collection}`, `/v7.0/users/${account.id}/${collection}`, () => ok({ [collection]: [] }, { total_count: 0 }), {
        headers: { authorization: `Bearer fixture-access-${account.id}` }, query: countQuery(namespace),
        min: 1, max: account.id === timeZoneTip.utc.id ? 2 : 1,
      });
    }
  }
  write('totp-create', 'POST', '/v7.0/users/2/totp_devices', 'totp_device', { label: 'Webui Self-Service TOTP' }, () => {
    state.totp = resourceRow(304, { label: 'Webui Self-Service TOTP', confirmed: false, enabled: false, created_at: stamp, updated_at: stamp, use_count: 0, last_use_at: null }, [2, 304]);
    return ok({ totp_device: { ...state.totp, secret: 'JBSWY3DPEHPK3PXP', provisioning_uri: 'otpauth://totp/fixture?secret=JBSWY3DPEHPK3PXP&issuer=vpsAdmin' } }, { path_params: [2, 304] });
  });
  read('totp-show', '/v7.0/users/2/totp_devices/304', () => ok({ totp_device: state.totp }, { path_params: [2, 304] }), { after: ['totp-create'] });
  write('totp-confirm', 'POST', '/v7.0/users/2/totp_devices/304/confirm', 'totp_device', { code: (value) => /^\d{6}$/.test(value) }, () => { state.totp.confirmed = true; state.totp.enabled = true; return ok({ totp_device: { recovery_code: 'fixture-recovery-code' } }, { path_params: [2, 304] }); }, { after: ['totp-create'] });
  for (const [id, fields, after] of [
    ['totp-edit', { label: 'Webui Self-Service TOTP Edited' }, ['totp-confirm']],
    ['totp-disable', { enabled: false }, ['totp-edit']],
    ['totp-enable', { enabled: true }, ['totp-disable']],
  ]) write(id, 'PUT', '/v7.0/users/2/totp_devices/304', 'totp_device', fields, (values) => { Object.assign(state.totp, values); return ok({ totp_device: state.totp }, { path_params: [2, 304] }); }, { after });
  routes.push({ id: 'totp-delete', method: 'DELETE', headers: { authorization: 'Bearer fixture-access-2' }, body: {}, path: '/v7.0/users/2/totp_devices/304', min: 1, max: 1, after: ['totp-enable'], response: () => { state.totp = null; return { json: ok({}) }; } });
  update('mfa-off-after-totp', 2, { enable_multi_factor_auth: false }, { after: ['totp-delete'] });
  const definition = {
    fixtures, state,
    session: {
      faviconMax: 13,
      identities, userRows,
      actions: {
        language: ['index'], webui_user_setting: ['index', 'set'], 'user.cluster_resource': ['index'],
        user: ['index', 'show', 'update', 'get_payment_instructions'],
        user_payment: [],
        vps: ['index'], 'user.public_key': ['index', 'show', 'create', 'update', 'delete'],
        user_session: ['index', 'show', 'update', 'close'], 'user.known_device': ['index', 'show', 'delete'],
        password_change_log: ['index', 'show'], 'user.mail_role_recipient': ['index'],
        'user.mail_template_recipient': ['index', 'show', 'update'], metrics_access_token: ['index', 'show', 'create', 'delete'],
        'user.webauthn_credential': ['index', 'show', 'update', 'delete'],
        'user.totp_device': ['index', 'show', 'create', 'confirm', 'update', 'delete'],
        'user_request.change': ['create'],
      },
    },
    routes,
  };
  definition.session.actionsByRole = { anonymous: {}, user: definition.session.actions };
  return definition;
}

module.exports = { usersSelfService };
