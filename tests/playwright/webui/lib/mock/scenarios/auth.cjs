const assert = require('node:assert/strict');
const { accounts, apiUser } = require('../accounts.cjs');
const { ok, resourceRow } = require('../http.cjs');
const { renderAuthView } = require('../session.cjs');

function auth() {
  const fixtures = accounts();
  fixtures.newsLog = { id: 601, message: 'Auth browser fixture news' };
  fixtures.passwordRecovery = { completionToken: 'fixture-recovery-completed', formToken: 'fixture-recovery-form' };
  fixtures.requiredPasswordReset = { id: 3, username: 'fixture-password-reset', password: 'fixture-reset-password', level: 1, profile: 'user' };
  const identities = [fixtures.admin, fixtures.user, fixtures.requiredPasswordReset];
  const userRows = Object.fromEntries(identities.map((identity) => [identity.id, apiUser(identity, {
    created_at: '2026-11-01T12:00:00Z', last_activity_at: '2026-11-01T12:00:00Z', object_state: 'active',
    expiration_date: null, monthly_payment: 100, paid_until: '2099-01-01', mailer_enabled: true,
    password_reset: false, lockout: false, info: '', address: 'Fixture address',
    enable_basic_auth: true, enable_token_auth: true, enable_oauth2_auth: true,
    enable_new_login_notification: true, enable_single_sign_on: true, preferred_logout_all: false,
    enable_multi_factor_auth: false,
  })]));
  const news = resourceRow(601, { message: fixtures.newsLog.message, published_at: '2026-11-01T12:00:00Z' });
  const publicActions = { news_log: ['index'], cluster: ['public_stats'], node: ['public_status'] };
  const userActions = { ...publicActions, user: ['index', 'show', 'update'], language: ['index', 'show'],
    'user.mail_role_recipient': ['index'] };
  const adminActions = { ...userActions, user: ['index', 'show', 'update', 'delete'], vps: ['index'],
    user_session: ['create'], user_request: [], 'user_request.change': ['create'],
    'user.totp_device': ['index'], 'user.webauthn_credential': ['index'] };
  const state = { languageChanges: 0 };
  let requiredResetRequest;
  const oauthQuery = (query) => {
    assert.equal(query.client_id, 'vpsadmin-webui-test');
    assert.equal(query.redirect_uri, 'http://webui.vpsadmin.test/?page=login&action=callback');
    assert.equal(query.code_challenge_method, 'S256');
    assert.match(query.state, /^[a-zA-Z0-9_-]{16,}$/);
    assert.match(query.code_challenge, /^[a-zA-Z0-9_-]{43}$/);
  };
  const view = (variant, language, values, extra = {}) => ({ ...extra, headers: { 'content-type': 'text/html', ...extra.headers }, body: renderAuthView(variant, language, values) });
  const languageFor = (req) => req.query.ui_locales === 'cs' ? 'cs' : 'en';
  const recoveryTheme = (theme) => assert.ok(['light', 'dark', 'auto'].includes(theme));
  const recoveryQuery = (query) => {
    if (Object.hasOwn(query, 'theme')) recoveryTheme(query.theme);
    const { theme, ...values } = query;
    return values;
  };
  const routes = [
    { id: 'auth.completed', method: 'GET', path: '/_auth/oauth2/authorize', query: oauthQuery,
      headers: { cookie: (value) => value?.includes(`vpsadmin_password_recovery_completed=${fixtures.passwordRecovery.completionToken}`) },
      response: (req) => view('oauth-completed', languageFor(req), { STATE: req.query.state, CHALLENGE: req.query.code_challenge, USER: req.query.user || '' }, { headers: { 'set-cookie': ['vpsadmin_password_recovery_completed=; Path=/; Max-Age=0', 'vpsadmin_password_recovery_completion_shown=; Path=/; Max-Age=0'] } }) },
    { id: 'auth.invalid-password', method: 'POST', path: '/_auth/oauth2/authorize', body: (body) => {
      oauthQuery(body); assert.equal(body.user, fixtures.admin.username); assert.equal(body.password, 'wrong-password');
    }, response: (req) => view('oauth-invalid', languageFor(req), { STATE: req.body.state, CHALLENGE: req.body.code_challenge, USER: req.body.user }) },
    { id: 'auth.required-reset', method: 'POST', path: '/_auth/oauth2/authorize', body: (body) => {
      oauthQuery(body); assert.equal(body.user, fixtures.requiredPasswordReset.username); assert.equal(body.password, fixtures.requiredPasswordReset.password);
    }, response: (req) => {
      requiredResetRequest = req.body;
      const response = view('oauth-reset', 'en', { STATE: req.body.state, CHALLENGE: req.body.code_challenge, USER: req.body.user });
      // The captured renderer context has a synthetic auth result object. Its
      // token representation is scenario data, never an authored HTML page.
      response.body = response.body.replace(/<input type="hidden" name="auth_token"[^\n]+/, '<input type="hidden" name="auth_token" value="fixture-required-reset">');
      response.body = response.body.replace(/#<OpenStruct user=#<User[^\n]*?>>/g, 'fixture-required-reset');
      response.body = response.body.replace(/(id="reset-login"\s+value=")[^"]*(")/, `$1${fixtures.requiredPasswordReset.username}$2`);
      return response;
    } },
    { id: 'auth.required-reset-cancel', method: 'POST', path: '/_auth/oauth2/authorize', after: ['auth.required-reset'],
      body: (body) => {
        assert.ok(requiredResetRequest);
        oauthQuery(body);
        assert.deepEqual(body, {
          client_id: requiredResetRequest.client_id, redirect_uri: requiredResetRequest.redirect_uri,
          response_type: 'code', scope: 'all', state: requiredResetRequest.state,
          code_challenge: requiredResetRequest.code_challenge, code_challenge_method: 'S256',
          ui_locales: 'en', theme: 'auto', auth_token: 'fixture-required-reset', webauthn: '0',
          new_password1: '', new_password2: '', cancel: 'Cancel',
        });
      },
      response: (req) => {
        const callback = new URL(req.body.redirect_uri);
        callback.searchParams.set('error', 'access_denied');
        callback.searchParams.set('state', req.body.state);
        return { status: 302, headers: { location: callback.href } };
      } },
    { id: 'auth.recovery-request', method: 'GET', path: '/oauth2/password-reset', min: 3, max: 10,
      query: (query) => {
        const values = recoveryQuery(query);
        for (const key of Object.keys(values)) assert.ok(['client_id', 'ui_locales', 'identifier'].includes(key));
        if (Object.hasOwn(values, 'client_id')) assert.equal(values.client_id, 'vpsadmin-webui-test');
        if (Object.hasOwn(values, 'ui_locales')) assert.ok(['en', 'cs'].includes(values.ui_locales));
        if (Object.hasOwn(values, 'identifier')) assert.ok(['', fixtures.admin.username].includes(values.identifier));
      },
      response: (req) => {
        let response = view('recovery-request', languageFor(req));
        if (req.query.identifier) response.body = response.body.replace(/(id="identifier"[\s\S]*?value=")[^"]*(")/, `$1${req.query.identifier}$2`);
        return response;
      } },
    { id: 'auth.recovery-submit', method: 'POST', path: '/oauth2/password-reset', body: (body) => {
      assert.deepEqual(Object.keys(body).sort(), ['client_id', 'csrf_token', 'identifier', 'theme', 'ui_locales']);
      recoveryTheme(body.theme);
      assert.match(body.identifier, /^unknown-default-\d+@example\.test$/); assert.match(body.csrf_token, /\S/);
      assert.equal(body.client_id, 'vpsadmin-webui-test');
      assert.equal(body.ui_locales, 'en');
    }, response: view('recovery-sent', 'en') },
    { id: 'auth.recovery-password', method: 'GET', path: '/oauth2/password-reset/password', min: 2, max: 3,
      query: (query) => {
        const values = recoveryQuery(query);
        for (const key of Object.keys(values)) assert.ok(['client_id', 'ui_locales'].includes(key));
        if (Object.hasOwn(values, 'client_id')) assert.equal(values.client_id, 'vpsadmin-webui-test');
        if (Object.hasOwn(values, 'ui_locales')) assert.equal(values.ui_locales, 'en');
      },
      headers: { cookie: (value) => value?.includes(`vpsadmin_password_recovery=${fixtures.passwordRecovery.formToken}`) },
      response: view('recovery-password', 'en', { CSRF: 'fixture-recovery-csrf' }) },
    { id: 'auth.recovery-expired', method: 'POST', path: '/oauth2/password-reset/password',
      query: { client_id: 'vpsadmin-webui-test', ui_locales: 'en' }, headers: { cookie: (value) => !value?.includes('vpsadmin_password_recovery=') },
      body: (body) => {
        recoveryTheme(body.theme);
        const { theme, ...values } = body;
        assert.deepEqual(values, { csrf_token: 'fixture-recovery-csrf', new_password: 'new-password-one', repeat_new_password: 'new-password-one', sign_out_all: '1' });
      },
      response: view('recovery-expired', 'en', {}, { status: 400 }) },
    { id: 'auth.recovery-link', method: 'GET', path: '/oauth2/password-reset/continue',
      query: (query) => assert.deepEqual(recoveryQuery(query), { client_id: 'vpsadmin-webui-test', ui_locales: 'cs' }),
      response: view('recovery-landing', 'cs') },
    { id: 'auth.recovery-link-rejected', method: 'POST', path: '/oauth2/password-reset/continue', query: { client_id: 'vpsadmin-webui-test', ui_locales: 'cs' },
      body: (body) => {
        assert.deepEqual(Object.keys(body).sort(), ['csrf_token', 'theme', 'token']);
        recoveryTheme(body.theme);
        assert.equal(body.token, 'invalid-token'); assert.match(body.csrf_token, /\S/);
      }, response: view('recovery-invalid', 'cs') },
    { id: 'auth.public-stats', method: 'GET', path: '/v7.0/cluster/public_stats', min: 2, max: 40, response: { json: ok({ cluster: { user_count: 2, vps_count: 0, ipv4_left: 10 } }) } },
    { id: 'auth.public-nodes', method: 'GET', path: '/v7.0/nodes/public_status', min: 2, max: 40, response: { json: ok({ nodes: [] }) } },
    { id: 'auth.news', method: 'GET', path: '/v7.0/news_logs', min: 1, max: 40,
      query: (query) => { if (Object.hasOwn(query, 'news_log[limit]')) assert.ok(['5', '25'].includes(query['news_log[limit]'])); assert.ok(Object.keys(query).every((key) => ['news_log[limit]', 'news_log[from_id]'].includes(key))); },
      response: { json: ok({ news_logs: [news] }, { total_count: 1 }) } },
    { id: 'auth.languages', method: 'GET', path: '/v7.0/languages', min: 1, max: 15, response: { json: ok({ languages: [resourceRow(1, { code: 'en', label: 'English' }), resourceRow(2, { code: 'cs', label: 'Czech' })] }) } },
    { id: 'auth.user-profile', method: 'GET', path: '/v7.0/users/2', min: 1, max: 8, response: { json: ok({ user: userRows[2] }, { path_params: [2] }) } },
    { id: 'auth.user-totp-count', method: 'GET', path: '/v7.0/users/2/totp_devices', min: 1, max: 1,
      headers: { authorization: 'Bearer fixture-access-1' }, body: null,
      query: { 'totp_device[enabled]': 'true', 'totp_device[limit]': '0', '_meta[count]': 'true' },
      response: { json: ok({ totp_devices: [] }, { total_count: 0 }) } },
    { id: 'auth.user-webauthn-count', method: 'GET', path: '/v7.0/users/2/webauthn_credentials', min: 1, max: 1,
      headers: { authorization: 'Bearer fixture-access-1' }, body: null,
      query: { 'webauthn_credential[enabled]': 'true', 'webauthn_credential[limit]': '0', '_meta[count]': 'true' },
      response: { json: ok({ webauthn_credentials: [] }, { total_count: 0 }) } },
    { id: 'auth.user-role-recipients', method: 'GET', path: '/v7.0/users/2/mail_role_recipients', min: 1, max: 8,
      response: { json: ok({ mail_role_recipients: [resourceRow('account', { label: 'Account management', description: 'Account management', to: '' }, [2, 'account'])] }) } },
    { id: 'auth.user-vps-count', method: 'GET', path: '/v7.0/vpses', min: 1, max: 8,
      query: { 'vps[user]': '2', 'vps[limit]': '0', '_meta[count]': 'true' }, response: { json: ok({ vpses: [] }, { total_count: 0 }) } },
    { id: 'auth.borrowed-session', method: 'POST', path: '/v7.0/user_sessions', headers: { authorization: 'Bearer fixture-access-1' },
      body: (body) => { assert.equal(body.user_session.user, 2); assert.equal(body.user_session.token_lifetime, 'renewable_auto'); assert.equal(body.user_session.token_interval, 1200); assert.match(body.user_session.label, /\(context switch\)$/); },
      response: { json: ok({ user_session: { token_full: 'fixture-borrowed-2' } }, { path_params: [901] }) } },
    { id: 'auth.borrowed-revoke', method: 'POST', path: '/_auth/token/tokens/revoke', body: {}, headers: { 'x-haveapi-auth-token': 'fixture-borrowed-2' }, response: { json: ok({ token: {} }) } },
    { id: 'auth.language', method: 'PUT', path: '/v7.0/users/2', min: 2, max: 2, body: (body) => {
      assert.deepEqual(body, { user: { language: state.languageChanges === 0 ? 2 : 1 } });
    }, response: (req) => { state.languageChanges += 1; userRows[2].language = resourceRow(req.body.user.language, { code: req.body.user.language === 2 ? 'cs' : 'en', label: 'Fixture language' }); return { json: ok({ user: userRows[2] }, { path_params: [2] }) }; } },
  ];
  return { fixtures, state, routes, session: { faviconMax: 31, identities, userRows, borrowedTokens: { 'fixture-borrowed-2': 2 },
    actionsByRole: { anonymous: publicActions, user: userActions, admin: adminActions } } };
}

module.exports = { auth };
