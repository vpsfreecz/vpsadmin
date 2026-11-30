const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { apiUser } = require('./accounts.cjs');
const { metadata, systemConfig } = require('./metadata.cjs');
const { ok, resourceRow } = require('./http.cjs');

// PHP exchanges the token while still holding the anonymous description, then
// reads current user/language before requesting authenticated metadata.
const anonymousActions = { system_config: ['index'], user: ['current'], language: ['index', 'show'] };
const sharedActions = {
  system_config: ['index'], user: ['current', 'touch'], cluster: ['show'],
  transaction_chain: ['index'], language: ['show'],
};

function mergeActions(left, right) {
  const result = { ...left };
  for (const [name, actions] of Object.entries(right || {})) result[name] = [...new Set([...(result[name] || []), ...actions])];
  return result;
}

function renderAuthView(variant, language = 'en', values = {}) {
  const html = fs.readFileSync(path.join(__dirname, 'auth-views', `${variant}.${language}.html`), 'utf8');
  return html.replace(/__FIXTURE_([A-Z_]+)__/g, (match, key) => {
    const value = values[key];
    return value === undefined ? match : String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  });
}

function withSession(definition) {
  if (!definition.session) return definition;
  const settings = definition.session;
  const hasMaintenanceLock = Object.hasOwn(settings, 'maintenanceLock');
  if (hasMaintenanceLock) assert.equal(typeof settings.maintenanceLock, 'function', 'session.maintenanceLock must be a function');
  const hasFavicon = Object.hasOwn(settings, 'faviconMax');
  if (hasFavicon) assert.ok(Number.isSafeInteger(settings.faviconMax) && settings.faviconMax > 0, 'session.faviconMax must be a positive safe integer');
  const identities = settings.identities || [];
  const rows = settings.userRows || {};
  const state = definition.state || {};
  const accessToken = (identity) => `fixture-access-${identity.id}`;
  const identityFor = (req) => {
    const token = req.headers.authorization?.replace(/^Bearer /, '') || req.headers['x-haveapi-oauth2-token'];
    const borrowed = settings.borrowedTokens?.[req.headers['x-haveapi-auth-token']];
    if (borrowed !== undefined) return identities.find((candidate) => candidate.id === borrowed);
    if (!token) return null;
    const identity = identities.find((candidate) => accessToken(candidate) === token);
    assert.ok(identity, 'Request used an undeclared synthetic identity');
    return identity;
  };
  const languageFor = (req) => req.headers['accept-language']?.startsWith('cs') ? 'cs' : 'en';
  const userFor = (identity) => rows[identity.id] || apiUser(identity);
  const profileFor = (identity) => identity?.profile || 'anonymous';
  const actionsFor = (profile) => mergeActions(
    profile === 'anonymous' ? anonymousActions : sharedActions,
    settings.actionsByRole?.[profile] === undefined
      ? (profile === 'anonymous' ? {} : settings.actions)
      : settings.actionsByRole[profile]
  );
  const template = (variant, language = 'en') => fs.readFileSync(path.join(__dirname, 'auth-views', `${variant}.${language}.html`), 'utf8');
  const replace = (html, values) => html.replace(/__FIXTURE_([A-Z_]+)__/g, (match, key) => {
    const value = values[key];
    return value === undefined ? match : String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  });

  const routes = [
    {
      id: 'session.description', method: 'OPTIONS', path: '/v7.0/', min: 1, max: 160,
      response: (req) => ({ json: metadata({ role: profileFor(identityFor(req)), language: languageFor(req), actions: actionsFor(profileFor(identityFor(req))) }) }),
    },
    {
      id: 'session.configuration', method: 'GET', path: '/v7.0/system_configs', min: 1, max: 80,
      response: (req) => {
        const envelope = systemConfig(profileFor(identityFor(req)), languageFor(req));
        if (settings.configurationRows) {
          const rows = settings.configurationRows({ role: profileFor(identityFor(req)), language: languageFor(req) });
          assert.ok(Array.isArray(rows), 'Scenario configuration rows must be an explicit finite array');
          envelope.response.system_configs.push(...JSON.parse(JSON.stringify(rows)));
        }
        const values = {
          'core.api_url': 'http://api.vpsadmin.test', 'core.auth_url': 'http://auth.vpsadmin.test',
          'core.logo_url': 'http://auth.vpsadmin.test/fixture-logo.svg',
          'webui.document_title': 'vpsAdmin', 'webui.base_url': 'http://webui.vpsadmin.test',
          ...(settings.configuration || {}),
        };
        for (const option of envelope.response.system_configs) {
          const key = `${option.category}.${option.name}`;
          if (Object.hasOwn(values, key)) {
            option.value = values[key];
            option.localized_value = values[key];
          }
        }
        return { json: envelope };
      },
    },
    {
      id: 'session.current', method: 'GET', path: '/v7.0/users/current', min: 0, max: 100,
      response: (req) => { const identity = identityFor(req); assert.ok(identity, 'Current user needs the declared session'); return { json: ok({ user: userFor(identity) }, { path_params: [identity.id] }) }; },
    },
    {
      id: 'session.touch', method: 'GET', path: (pathname) => /^\/v7\.0\/users\/\d+\/touch$/.test(pathname), min: 0, max: 400,
      match: (req) => identityFor(req)?.id === Number(req.url.pathname.split('/')[3]),
      response: (req) => ({ json: ok({ user: userFor(identityFor(req)) }, { path_params: [identityFor(req).id] }) }),
    },
    { id: 'session.cluster', method: 'GET', path: '/v7.0/cluster', min: 0, max: 400, match: (req) => Boolean(identityFor(req)), response: hasMaintenanceLock ? () => {
      const maintenanceLock = settings.maintenanceLock();
      assert.equal(typeof maintenanceLock, 'boolean', 'session.maintenanceLock must return a Boolean');
      return { json: ok({ cluster: { maintenance_lock: maintenanceLock, maintenance_lock_reason: null } }) };
    } : { json: ok({ cluster: { maintenance_lock: false, maintenance_lock_reason: null } }) } },
    // Explicitly bounded shared sidebar reads; domains that assert transaction
    // contents provide their own matching routes before this shared empty read.
    { id: 'session.sidebar', method: 'GET', path: '/v7.0/transaction_chains', query: { 'transaction_chain[limit]': '10' }, min: 0, max: 400, response: { json: ok({ transaction_chains: [] }, { total_count: 0 }) } },
    {
      id: 'session.authorize', method: 'GET', path: '/_auth/oauth2/authorize', min: 0, max: 100,
      query: (query) => {
        assert.equal(query.client_id, 'vpsadmin-webui-test');
        assert.equal(query.redirect_uri, 'http://webui.vpsadmin.test/?page=login&action=callback');
        assert.equal(query.response_type, 'code');
        assert.equal(query.scope, 'all');
        assert.match(query.state, /^[a-zA-Z0-9_-]{16,}$/);
        assert.match(query.code_challenge, /^[a-zA-Z0-9_-]{43}$/);
        assert.equal(query.code_challenge_method, 'S256');
      },
      response: (req) => ({ headers: { 'content-type': 'text/html' }, body: replace(template('oauth-credentials', req.query.ui_locales === 'cs' ? 'cs' : 'en'), { STATE: req.query.state, CHALLENGE: req.query.code_challenge, USER: req.query.user || '' }) }),
    },
    {
      id: 'session.credentials', method: 'POST', path: '/_auth/oauth2/authorize', min: 0, max: 100,
      body: (body) => {
        assert.equal(body.client_id, 'vpsadmin-webui-test');
        assert.equal(body.redirect_uri, 'http://webui.vpsadmin.test/?page=login&action=callback');
        assert.equal(body.code_challenge_method, 'S256');
        assert.match(body.state, /^[a-zA-Z0-9_-]{16,}$/);
        const identity = identities.find((candidate) => candidate.username === body.user);
        assert.ok(identity && identity.password === body.password, 'Credentials differ from the declared scenario');
      },
      response: (req) => {
        const identity = identities.find((candidate) => candidate.username === req.body.user);
        return { status: 302, headers: { location: `http://webui.vpsadmin.test/?page=login&action=callback&code=fixture-code-${identity.id}&state=${encodeURIComponent(req.body.state)}` } };
      },
    },
    {
      id: 'session.exchange', method: 'POST', path: '/_auth/oauth2/token', min: 0, max: 100,
      body: (body) => {
        assert.deepEqual(Object.keys(body).sort(), ['client_id', 'client_secret', 'code', 'code_verifier', 'grant_type', 'redirect_uri']);
        assert.equal(body.client_id, 'vpsadmin-webui-test'); assert.equal(body.client_secret, 'synthetic-fixture-client');
        assert.equal(body.redirect_uri, 'http://webui.vpsadmin.test/?page=login&action=callback');
        assert.equal(body.grant_type, 'authorization_code'); assert.match(body.code, /^fixture-code-\d+$/); assert.match(body.code_verifier, /^[a-zA-Z0-9._~-]{43,128}$/);
      },
      response: (req) => {
        const identity = identities.find((candidate) => `fixture-code-${candidate.id}` === req.body.code);
        assert.ok(identity, 'Undeclared authorization fixture');
        return { json: { access_token: accessToken(identity), token_type: 'Bearer', expires_in: 3600, refresh_token: `fixture-refresh-${identity.id}` } };
      },
    },
    {
      id: 'session.revoke', method: 'POST', path: '/_auth/oauth2/revoke', min: 0, max: 100,
      body: (body) => { assert.equal(body.client_id, 'vpsadmin-webui-test'); assert.equal(body.client_secret, 'synthetic-fixture-client'); assert.ok(identities.some((identity) => body.token === accessToken(identity))); },
      response: { json: {} },
    },
    // The actual PHP login helper may resolve the user's language through
    // Language#index before reloading authenticated metadata. Domains with a
    // declared language route keep their authored data and call counts.
    ...(!definition.routes.some((route) => route.method === 'GET' && route.path === '/v7.0/languages') ? [{
      id: 'session.languages', method: 'GET', path: '/v7.0/languages', min: 0, max: 100,
      response: { json: ok({ languages: [resourceRow(1, { code: 'en', label: 'English' }), resourceRow(2, { code: 'cs', label: 'Česky' })] }) },
    }] : []),
    { id: 'session.logo', method: 'GET', path: '/fixture-logo.svg', min: 0, max: 100, response: { headers: { 'content-type': 'image/svg+xml' }, body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><text y="24">vpsFree.cz</text></svg>' } },
    ...(hasFavicon ? [{
      id: 'session.favicon', method: 'GET', path: '/favicon.ico', query: {}, body: null,
      match: (req) => req.rawBody === '', min: 0, max: settings.faviconMax,
      response: { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: '' },
    }] : []),
    {
      id: 'session.webauthn-cancel', method: 'POST', path: '/webauthn/registration/new', min: 0, max: 20,
      body: (body) => {
        const identity = identities.find((candidate) => accessToken(candidate) === body.access_token);
        assert.ok(identity, 'Passkey view needs a declared scenario identity');
        assert.equal(body.redirect_uri, `http://webui.vpsadmin.test/?page=adminm&action=webauthn_register&id=${identity.id}`);
      },
      response: (req) => ({ headers: { 'content-type': 'text/html' }, body: template('webauthn-register')
        .replace('"__FIXTURE_REDIRECT__"', JSON.stringify(req.body.redirect_uri))
        .replace('"__FIXTURE_ACCESS_TOKEN__"', JSON.stringify(req.body.access_token)) }),
    },
  ];
  return { ...definition, state, routes: [...definition.routes, ...routes] };
}

module.exports = { anonymousActions, withSession, mergeActions, renderAuthView, sharedActions };
