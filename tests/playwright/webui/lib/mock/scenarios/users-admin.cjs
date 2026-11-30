const assert = require('node:assert/strict');
const { accounts, apiUser } = require('../accounts.cjs');
const { ok, resourceRow } = require('../http.cjs');

const stamp = '2026-11-01T12:00:00Z';
const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICdl1OmUwRKSkYjismjOiW46qAeMkIFwYfKNNSUaIbC6 webui-admin-managed@test';

function payload(namespace, fields) {
  return (body) => {
    assert.deepEqual(Object.keys(body || {}), [namespace]);
    assert.deepEqual(Object.keys(body[namespace]).sort(), Object.keys(fields).sort());
    for (const [name, expected] of Object.entries(fields)) {
      const value = body[namespace][name];
      if (typeof expected === 'function') assert.notEqual(expected(value), false, name);
      else if (typeof expected === 'boolean') assert.ok([expected, String(expected), expected ? '1' : '0'].includes(value), name);
      else assert.equal(String(value ?? ''), String(expected ?? ''), name);
    }
    return true;
  };
}

// Only authored list filters/includes are accepted; no arbitrary query becomes
// an empty successful response. Exact mutation bodies are checked separately.
function query(namespace, fields, meta = {}) {
  const allowed = Object.fromEntries(Object.entries(fields).map(([name, value]) => [`${namespace}[${name}]`, value]));
  for (const [name, value] of Object.entries(meta)) allowed[`_meta[${name}]`] = value;
  return (values) => {
    for (const [name, value] of Object.entries(values)) {
      assert.ok(Object.hasOwn(allowed, name), `Unexpected query ${name}`);
      const expected = allowed[name];
      if (typeof expected === 'function') assert.notEqual(expected(value), false, name);
      else assert.equal(String(value), String(expected), name);
    }
    return true;
  };
}

function usersAdmin() {
  const identity = accounts();
  const managed = {
    id: 31, username: 'fixture-admin-managed', password: 'fixture-managed-password',
    email: 'fixture-admin-managed@example.test', level: 2, profile: 'user', monthlyPayment: 100,
    publicKey: { id: 211, label: 'Webui Admin Managed Seed Key' },
    userSession: { id: 311, label: 'Webui Admin Managed Session', editedLabel: 'Webui Admin Managed Session Edited' },
    resourcePackage: { id: 611, label: 'Webui Admin Managed Package' },
    environmentConfig: { id: 621 }, incomingPayment: { id: 711, state: 'unmatched' },
  };
  const request = (id, action) => ({ id, type: 'change', reason: `Webui admin ${action} request`, fullName: `Requested ${action} name`, email: `${action}@example.test`, address: `Requested ${action} address` });
  managed.approvalRequests = {
    approve: request(811, 'approve'), deny: request(812, 'deny'), ignore: request(813, 'ignore'),
    hardDeletedDenied: { ...request(814, 'hard-deleted'), userId: 91 },
  };
  const fixtures = { ...identity, adminMembers: { managed }, environment: { id: 1, label: 'Fixture environment' } };
  const memberRow = (account) => apiUser(account, {
    full_name: account.username, created_at: stamp, last_activity_at: stamp, address: 'Fixture address', info: '',
    object_state: 'active', expiration_date: null, monthly_payment: 100, paid_until: '2099-01-01T00:00:00Z',
    mailer_enabled: true, password_reset: false, lockout: false, time_zone: 'UTC',
    enable_basic_auth: true, enable_token_auth: true, enable_oauth2_auth: true,
    enable_new_login_notification: true, enable_single_sign_on: true, preferred_logout_all: false,
    enable_multi_factor_auth: false,
  });
  const userRows = { 1: memberRow(identity.admin), 31: memberRow(managed) };
  const environment = resourceRow(1, { ...fixtures.environment, name: 'fixture', user: null });
  const cpu = resourceRow(1, { name: 'cpu', label: 'CPU', stepsize: 1 });
  const state = {
    userRows, created: null, key: null, sessionLabel: managed.userSession.label, sessionClosed: false, token: null,
    package: null, environmentConfig: resourceRow(621, { environment, can_create_vps: true, can_destroy_vps: true, max_vps_count: 10, vps_lifetime: 0, default: true }, [31, 621]),
    roleTo: '', templateTo: '', payments: [], incoming: resourceRow(711, {
      id: 711, state: 'unmatched', transaction_id: 'fixture-bank-711', date: stamp, created_at: stamp,
      transaction_type: 'credit', amount: 100, currency: 'CZK', src_amount: null, src_currency: null,
      account_name: 'Fixture payer', user_ident: 'fixture payer', user_message: 'webui admin managed payment',
      vs: '31', ks: '', ss: '', comment: '',
    }),
    requests: {}, passwordChanges: [],
  };
  for (const [action, data] of Object.entries(managed.approvalRequests)) {
    state.requests[data.id] = resourceRow(data.id, {
      id: data.id, user: action === 'hardDeletedDenied' ? null : userRows[31], raw_user_id: data.userId || 31,
      admin: action === 'hardDeletedDenied' ? userRows[1] : null,
      state: action === 'hardDeletedDenied' ? 'denied' : 'awaiting',
      full_name: data.fullName, email: data.email, address: data.address, change_reason: data.reason,
      created_at: stamp, updated_at: stamp, reason: '',
      client_ip_addr: '203.0.113.81', client_ip_ptr: 'fixture-request.example.test', api_ip_addr: '127.0.0.1', api_ip_ptr: 'localhost',
    });
  }
  const routes = [];
  const read = (id, path, response, options = {}) => routes.push({
    id, method: 'GET', path, headers: { authorization: 'Bearer fixture-access-1' }, min: 1, max: 100, response: (req) => ({ json: response(req) }), ...options,
  });
  const write = (id, method, path, namespace, fields, response, options = {}) => routes.push({
    id, method, path, headers: { authorization: 'Bearer fixture-access-1' }, body: payload(namespace, fields), min: 1, max: 1,
    response: (req) => ({ json: response(req.body[namespace]) }), ...options,
  });
  const update = (id, userId, fields, options = {}) => write(id, 'PUT', `/v7.0/users/${userId}`, 'user', fields, (values) => {
    const row = userRows[userId];
    for (const name of Object.keys(fields)) {
      if (name === 'language') row.language = Number(values[name]) === 2 ? resourceRow(2, { code: 'cs', label: 'Czech' }) : resourceRow(1, { code: 'en', label: 'English' });
      else row[name] = typeof fields[name] === 'boolean' ? [true, 'true', '1'].includes(values[name]) : values[name];
    }
    return ok({ user: row }, { path_params: [userId] });
  }, options);
  const limit = (value) => ['0', '1', '10', '12', '25', '50', '100'].includes(String(value));
  read('members', '/v7.0/users', (req) => {
    const filtered = req.query['user[login]'];
    const rows = filtered ? [userRows[31]] : [userRows[1], userRows[31], ...(state.created ? [state.created] : [])];
    return ok({ users: rows }, { total_count: rows.length });
  }, { query: query('user', { limit, from_id: (value) => ['0', '30'].includes(value), login: managed.username, email: managed.email, level: 2, object_state: 'active' }, { includes: 'language', no_limit: 'true', count: 'true' }) });
  for (const id of [1, 31, 32]) {
    read(`member-${id}`, `/v7.0/users/${id}`, () => ok({ user: userRows[id] }, { path_params: [id] }), { min: id === 1 ? 0 : 1 });
    read(`role-recipients-${id}`, `/v7.0/users/${id}/mail_role_recipients`, () => ok({ mail_role_recipients: [
      resourceRow('account', { label: 'Account management', description: 'Account management', to: state.roleTo }, [id, 'account']),
    ] }), { min: id === 1 ? 0 : 1 });
  }
  for (const userId of [31, 32]) {
    for (const [child, namespace] of [['totp_devices', 'totp_device'], ['webauthn_credentials', 'webauthn_credential']]) {
      routes.push({ id: `member-${userId}.${namespace}-count`, method: 'GET', path: `/v7.0/users/${userId}/${child}`,
        query: { [`${namespace}[enabled]`]: 'true', [`${namespace}[limit]`]: '0', '_meta[count]': 'true' },
        body: null, headers: { authorization: 'Bearer fixture-access-1' },
        min: userId === 32 ? 3 : 20, max: userId === 32 ? 3 : 22,
        after: userId === 32 ? ['member-create'] : [],
        match: () => userId === 31 || state.created?.id === 32,
        response: { json: ok({ [child]: [] }, { total_count: 0, path_params: [userId] }) } });
    }
  }
  read('member-vps-counts', '/v7.0/vpses', () => ok({ vpses: [] }, { total_count: 0 }), {
    query: query('vps', { user: (value) => ['1', '31', '32'].includes(String(value)), environment: 1, limit: 0 }, { count: 'true' }),
  });
  write('member-create', 'POST', '/v7.0/users', 'user', {
    login: (value) => /^webui-admin-created-[a-z0-9]+-[a-z0-9]{1,4}$/.test(value),
    password: (value) => /^webuiCreatedPassword[a-z0-9]+$/.test(value),
    full_name: 'Webui Admin Created User', email: (value) => /^webui-admin-created-[a-z0-9]+-[a-z0-9]{1,4}@example\.test$/.test(value),
    address: 'Webui Admin Created Address', level: 2, info: '', monthly_payment: 100, mailer_enabled: false,
  }, (values) => {
    assert.equal(values.email, `${values.login}@example.test`);
    state.created = memberRow({ id: 32, username: values.login, level: 2 });
    Object.assign(state.created, values);
    userRows[32] = state.created;
    return ok({ user: state.created }, { path_params: [32] });
  });
  update('member-edit', 32, {
    login: (value) => value === state.created.login, level: 2, info: 'Webui admin edit_member coverage',
    mailer_enabled: false, password_reset: false, lockout: false, language: 1, time_zone: 'UTC',
  }, { after: ['member-create'] });
  write('member-hard-delete', 'DELETE', '/v7.0/users/32', 'user', { object_state: 'hard_delete' }, () => {
    state.created = null;
    return ok({ user: {} });
  }, { after: ['member-edit'] });

  for (const [id, restoring] of [['managed-password-temporary', false], ['managed-password-restored', true]]) {
    write(id, 'PUT', '/v7.0/users/31', 'user', {
      new_password: (value) => restoring ? value === managed.password : /^webuiAdminManaged[a-z0-9]+$/.test(value), logout_sessions: false,
    }, () => {
      state.passwordChanges.unshift(resourceRow(restoring ? 512 : 511, { source: 'administrator', user: userRows[31], user_session: resourceRow(1, { user: userRows[1] }), user_session_id: 1, user_session_owned_by_user: false, created_at: stamp, client_ip_addr: '203.0.113.81', client_ip_ptr: 'playwright-password-change.example.test', user_agent: 'webui-playwright-password-change/admin' }));
      return ok({ user: userRows[31] }, { path_params: [31] });
    }, restoring ? { after: ['managed-password-temporary'] } : {});
  }
  read('managed-password-history', '/v7.0/password_change_logs', () => ok({ password_change_logs: [
    ...state.passwordChanges,
    resourceRow(510, { source: 'forced_reset', user_session: null, admin: null, created_at: stamp, client_ip_addr: '203.0.113.81', client_ip_ptr: 'playwright-password-change.example.test', user_agent: `webui-playwright-password-change/${'long-client-detail-'.repeat(20)}` }),
  ] }, { total_count: 3 }), { query: query('password_change_log', { user: 31, limit: 25 }, { includes: 'user_session,user_session__user' }), after: ['managed-password-restored'] });
  update('admin-language-cs', 1, { language: 2 });
  update('admin-language-en', 1, { language: 1 }, { after: ['admin-language-cs'] });
  read('languages', '/v7.0/languages', () => ok({ languages: [resourceRow(1, { code: 'en', label: 'English' }), resourceRow(2, { code: 'cs', label: 'Czech' })] }));
  update('managed-auth-off', 31, { enable_basic_auth: false, enable_token_auth: false, enable_new_login_notification: false });
  update('managed-auth-on', 31, { enable_basic_auth: true, enable_token_auth: true, enable_new_login_notification: true }, { after: ['managed-auth-off'] });
  update('managed-session-off', 31, { enable_single_sign_on: false, preferred_session_length: 300, preferred_logout_all: true });
  update('managed-session-on', 31, { enable_single_sign_on: true, preferred_session_length: 1200, preferred_logout_all: false }, { after: ['managed-session-off'] });
  update('managed-mfa-on', 31, { enable_multi_factor_auth: true });
  update('managed-mfa-off', 31, { enable_multi_factor_auth: false }, { after: ['managed-mfa-on'] });

  const seedKey = resourceRow(211, { label: managed.publicKey.label, key, auto_add: false, created_at: stamp, updated_at: stamp, fingerprint: 'SHA256:fixture-managed' }, [31, 211]);
  read('managed-keys', '/v7.0/users/31/public_keys', () => ok({ public_keys: [seedKey, ...(state.key ? [state.key] : [])] }));
  write('managed-key-add', 'POST', '/v7.0/users/31/public_keys', 'public_key', { label: 'Webui Admin Managed Key Added', key, auto_add: true }, (values) => {
    state.key = resourceRow(212, { ...seedKey, ...values, id: 212 }, [31, 212]); return ok({ public_key: state.key }, { path_params: [31, 212] });
  });
  read('managed-key-show', '/v7.0/users/31/public_keys/212', () => ok({ public_key: state.key }, { path_params: [31, 212] }), { after: ['managed-key-add'] });
  write('managed-key-edit', 'PUT', '/v7.0/users/31/public_keys/212', 'public_key', { label: 'Webui Admin Managed Key Added Edited', key, auto_add: false }, (values) => {
    Object.assign(state.key, values); return ok({ public_key: state.key }, { path_params: [31, 212] });
  }, { after: ['managed-key-add'] });
  routes.push({ id: 'managed-key-delete', method: 'DELETE', headers: { authorization: 'Bearer fixture-access-1' }, path: '/v7.0/users/31/public_keys/212', body: {}, min: 1, max: 1, after: ['managed-key-edit'], response: () => { state.key = null; return { json: ok({ public_key: {} }) }; } });
  const session = () => resourceRow(311, { label: state.sessionLabel, user: userRows[31], admin: null, auth_type: 'token', token_fragment: 'fixture', client_ip_addr: '203.0.113.81', client_ip_ptr: 'fixture-managed.example.test', api_ip_addr: '127.0.0.1', api_ip_ptr: 'localhost', user_agent: 'webui-playwright-admin-managed', client_version: 'webui-playwright-admin-managed', created_at: stamp, last_request_at: stamp, request_count: 1, token_lifetime: 3600, token_interval: 60, closed_at: state.sessionClosed ? stamp : null, scope: [] });
  read('managed-session-list', '/v7.0/user_sessions', () => ok({ user_sessions: [session()] }, { total_count: 1 }), {
    min: 0, query: query('user_session', { user: 31, limit: 25, state: (value) => ['open', 'closed', 'all'].includes(value) }, { includes: 'admin' }),
  });
  read('managed-session-show', '/v7.0/user_sessions/311', () => ok({ user_session: session() }, { path_params: [311] }));
  write('managed-session-edit', 'PUT', '/v7.0/user_sessions/311', 'user_session', { label: managed.userSession.editedLabel }, (values) => { state.sessionLabel = values.label; return ok({ user_session: session() }, { path_params: [311] }); });
  routes.push({ id: 'managed-session-close', method: 'POST', headers: { authorization: 'Bearer fixture-access-1' }, path: '/v7.0/user_sessions/311', body: {}, min: 1, max: 1, after: ['managed-session-edit'], response: () => { state.sessionClosed = true; return { json: ok({ user_session: {} }) }; } });
  read('managed-metrics-list', '/v7.0/metrics_access_tokens', () => ok({ metrics_access_tokens: state.token ? [state.token] : [] }), { query: query('metrics_access_token', { user: 31 }) });
  write('managed-metrics-create', 'POST', '/v7.0/metrics_access_tokens', 'metrics_access_token', { user: 31, metric_prefix: 'webui_admin_managed' }, () => {
    state.token = resourceRow(411, { user: userRows[31], access_token: 'fixture-managed-metrics-token', metric_prefix: 'webui_admin_managed', use_count: 0, last_use: null, created_at: stamp, updated_at: stamp });
    return ok({ metrics_access_token: state.token }, { path_params: [411] });
  });
  read('managed-metrics-show', '/v7.0/metrics_access_tokens/411', () => ok({ metrics_access_token: state.token }, { path_params: [411] }), { after: ['managed-metrics-create'] });
  routes.push({ id: 'managed-metrics-delete', method: 'DELETE', headers: { authorization: 'Bearer fixture-access-1' }, path: '/v7.0/metrics_access_tokens/411', body: {}, min: 1, max: 1, after: ['managed-metrics-create'], response: () => { state.token = null; return { json: ok({ metrics_access_token: {} }) }; } });

  read('environments', '/v7.0/environments', () => ok({ environments: [environment] }));
  read('available-packages', '/v7.0/cluster_resource_packages', () => ok({ cluster_resource_packages: [resourceRow(611, managed.resourcePackage)] }), { query: query('cluster_resource_package', { user: '' }) });
  read('managed-packages', '/v7.0/user_cluster_resource_packages', () => ok({ user_cluster_resource_packages: state.package ? [state.package] : [] }), { query: query('user_cluster_resource_package', { user: 31 }, { includes: 'environment' }) });
  write('managed-package-add', 'POST', '/v7.0/user_cluster_resource_packages', 'user_cluster_resource_package', { user: 31, environment: 1, cluster_resource_package: 611, comment: 'Webui admin package add', from_personal: false }, (values) => {
    state.package = resourceRow(612, { ...values, user: userRows[31], environment, cluster_resource_package: resourceRow(611, managed.resourcePackage), label: managed.resourcePackage.label, is_personal: false, created_at: stamp, added_by: userRows[1] });
    return ok({ user_cluster_resource_package: state.package }, { path_params: [612] });
  });
  read('managed-package-show', '/v7.0/user_cluster_resource_packages/612', () => ok({ user_cluster_resource_package: state.package }, { path_params: [612] }), { after: ['managed-package-add'] });
  read('managed-package-items', '/v7.0/user_cluster_resource_packages/612/items', () => ok({ items: [resourceRow(1, { cluster_resource: cpu, value: 2 }, [612, 1])] }), { query: query('item', {}, { includes: 'cluster_resource' }), after: ['managed-package-add'] });
  write('managed-package-edit', 'PUT', '/v7.0/user_cluster_resource_packages/612', 'user_cluster_resource_package', { comment: 'Webui admin package edited' }, (values) => { Object.assign(state.package, values); return ok({ user_cluster_resource_package: state.package }, { path_params: [612] }); }, { after: ['managed-package-add'] });
  routes.push({ id: 'managed-package-delete', method: 'DELETE', headers: { authorization: 'Bearer fixture-access-1' }, path: '/v7.0/user_cluster_resource_packages/612', body: {}, min: 1, max: 1, after: ['managed-package-edit'], response: () => { state.package = null; return { json: ok({ user_cluster_resource_package: {} }) }; } });
  read('managed-resources', '/v7.0/users/31/cluster_resources', () => ok({ cluster_resources: [resourceRow(1, { environment, cluster_resource: cpu, value: 2, used: 0, free: 2 }, [31, 1])] }), { query: query('cluster_resource', {}, { includes: 'environment,cluster_resource' }) });
  read('managed-environment-list', '/v7.0/users/31/environment_configs', () => ok({ environment_configs: [state.environmentConfig] }), { query: query('environment_config', {}, { includes: 'environment' }) });
  read('managed-environment-show', '/v7.0/users/31/environment_configs/621', () => ok({ environment_config: state.environmentConfig }, { path_params: [31, 621] }), { query: query('environment_config', {}, { includes: 'environment' }) });
  write('managed-environment-customize', 'PUT', '/v7.0/users/31/environment_configs/621', 'environment_config', { can_create_vps: true, can_destroy_vps: true, vps_lifetime: 0, max_vps_count: 17, default: false }, (values) => {
    Object.assign(state.environmentConfig, values, { default: false }); return ok({ environment_config: state.environmentConfig }, { path_params: [31, 621] });
  });
  write('managed-environment-reset', 'PUT', '/v7.0/users/31/environment_configs/621', 'environment_config', { default: true }, () => {
    Object.assign(state.environmentConfig, { default: true, max_vps_count: 10 }); return ok({ environment_config: state.environmentConfig }, { path_params: [31, 621] });
  }, { after: ['managed-environment-customize'] });
  write('managed-role-recipient', 'PUT', '/v7.0/users/31/mail_role_recipients/account', 'mail_role_recipient', { to: 'admin-role@example.test' }, (values) => { state.roleTo = values.to; return ok({ mail_role_recipient: resourceRow('account', { to: state.roleTo }, [31, 'account']) }, { path_params: [31, 'account'] }); });
  read('managed-template-recipients', '/v7.0/users/31/mail_template_recipients', () => ok({ mail_template_recipients: [resourceRow('user_create', { label: 'Account created', description: 'Account notification', enabled: true, to: state.templateTo }, [31, 'user_create'])] }));
  write('managed-template-recipient', 'PUT', '/v7.0/users/31/mail_template_recipients/user_create', 'mail_template_recipient', { to: 'admin-template@example.test', enabled: true }, (values) => { state.templateTo = values.to; return ok({ mail_template_recipient: resourceRow('user_create', values, [31, 'user_create']) }, { path_params: [31, 'user_create'] }); });

  read('managed-payments', '/v7.0/user_payments', () => ok({ user_payments: state.payments }, { total_count: state.payments.length }), { query: query('user_payment', { user: 31, accounted_by: 1, limit: 10 }, { includes: (value) => ['accounted_by', 'user,accounted_by'].includes(value) }) });
  write('managed-paid-until', 'PUT', '/v7.0/user_accounts/31', 'user_account', { paid_until: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) }, (values) => { userRows[31].paid_until = values.paid_until; return ok({ user_account: resourceRow(31, values) }, { path_params: [31] }); });
  const payment = (id, incomingId = null) => resourceRow(id, { user: userRows[31], accounted_by: userRows[1], incoming_payment: incomingId ? state.incoming : null, amount: 100, created_at: stamp, from_date: '2026-11-01', to_date: '2026-12-01' });
  write('managed-payment-add', 'POST', '/v7.0/user_payments', 'user_payment', { user: 31, amount: 100 }, () => { const row = payment(721); state.payments.push(row); return ok({ user_payment: row }, { path_params: [row.id] }); });
  read('incoming-payments', '/v7.0/incoming_payments', () => ok({ incoming_payments: [state.incoming] }, { total_count: 1 }), { query: query('incoming_payment', { limit: (value) => ['10', '25'].includes(value), from_id: 712, state: 'unmatched' }) });
  read('incoming-payment-show', '/v7.0/incoming_payments/711', () => ok({ incoming_payment: state.incoming }, { path_params: [711] }));
  write('incoming-payment-ignore', 'PUT', '/v7.0/incoming_payments/711', 'incoming_payment', { state: 'ignored' }, () => { state.incoming.state = 'ignored'; return ok({ incoming_payment: state.incoming }, { path_params: [711] }); });
  write('incoming-payment-assign', 'POST', '/v7.0/user_payments', 'user_payment', { user: 31, incoming_payment: 711 }, () => {
    state.incoming.state = 'processed'; const row = payment(722, 711); state.payments.push(row); return ok({ user_payment: row }, { path_params: [row.id] });
  }, { after: ['incoming-payment-ignore'] });
  read('estimated-income', '/v7.0/payment_stat/estimate_income', () => ok({ payment_stat: { estimated_income: 100, user_count: 1 } }), { query: query('payment_stat', { year: (value) => /^20\d{2}$/.test(value), month: (value) => Number(value) >= 1 && Number(value) <= 12, select: 'all_until', duration: 1 }) });

  read('change-requests', '/v7.0/user_request/changes', (req) => {
    const rows = Object.values(state.requests).filter((row) => row.state === (req.query['change[state]'] || 'awaiting'));
    return ok({ changes: rows }, { total_count: rows.length });
  }, { query: query('change', { state: (value) => ['awaiting', 'denied'].includes(value), user: 31, limit: (value) => ['10', '50'].includes(value) }) });
  read('registration-requests', '/v7.0/user_request/registrations', () => ok({ registrations: [] }, { total_count: 0 }), { min: 1, query: query('registration', { state: 'awaiting', limit: 50 }) });
  for (const data of Object.values(managed.approvalRequests)) {
    read(`change-request-${data.id}`, `/v7.0/user_request/changes/${data.id}`, () => ok({ change: state.requests[data.id] }, { path_params: [data.id] }));
  }
  for (const action of ['approve', 'deny', 'ignore']) {
    const data = managed.approvalRequests[action];
    write(`request-${action}`, 'POST', `/v7.0/user_request/changes/${data.id}/resolve`, 'change', {
      action, full_name: data.fullName, email: data.email, address: data.address, reason: `Webui admin ${action} coverage`,
    }, (values) => {
      const row = state.requests[data.id];
      Object.assign(row, { state: { approve: 'approved', deny: 'denied', ignore: 'ignored' }[action], admin: userRows[1], reason: values.reason });
      if (action === 'approve') Object.assign(userRows[31], { full_name: values.full_name, email: values.email, address: values.address });
      return ok({ change: {} });
    }, { after: [`change-request-${data.id}`] });
  }
  const definition = {
    fixtures, state, routes,
    session: {
      faviconMax: 6,
      identities: [identity.admin], userRows,
      actions: {
        language: ['index'], user: ['index', 'show', 'create', 'update', 'delete'], vps: ['index'],
        'user.totp_device': ['index'], 'user.webauthn_credential': ['index'],
        'user.public_key': ['index', 'show', 'create', 'update', 'delete'],
        user_session: ['index', 'show', 'update', 'close'], password_change_log: ['index', 'show'],
        metrics_access_token: ['index', 'show', 'create', 'delete'],
        environment: ['index', 'show'], cluster_resource: ['show'], cluster_resource_package: ['index', 'show'],
        user_cluster_resource_package: ['index', 'show', 'create', 'update', 'delete'],
        'user_cluster_resource_package.item': ['index'], 'user.cluster_resource': ['index'],
        'user.environment_config': ['index', 'show', 'update'],
        'user.mail_role_recipient': ['index', 'update'], 'user.mail_template_recipient': ['index', 'show', 'update'],
        user_account: ['update'], user_payment: ['index', 'create'], incoming_payment: ['index', 'show', 'update'],
        payment_stats: ['estimate_income'], 'user_request.change': ['index', 'show', 'resolve'], 'user_request.registration': ['index'],
      },
    },
  };
  definition.session.actionsByRole = { anonymous: {}, admin: definition.session.actions };
  return definition;
}

module.exports = { usersAdmin };
