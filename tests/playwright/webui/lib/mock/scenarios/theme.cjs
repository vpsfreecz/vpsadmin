const assert = require('node:assert/strict');
const { ok, resourceRow } = require('../http.cjs');
const { readonlyOverview } = require('./navigation-readonly.cjs');

// Only the overview, header and unsubmitted history form are consumed here.
// Domain mutations are absent; the two language updates use ordinary PHP CSRF.
function theme() {
  const base = readonlyOverview();
  const { fixtures, userRows } = base;
  const actions = { ...base.actions, user: ['show', 'update'], language: ['index', 'show'], object_history: ['index'] };
  const publicActions = { cluster: ['public_stats'], node: ['public_status'], news_log: ['index'] };
  const state = { languageChanges: 0 };
  const routes = base.routes.map((route) => ({
    ...route, body: null, min: 1, max: 24,
    headers: { authorization: (value) => value === undefined || /^Bearer fixture-access-[12]$/.test(value) },
    match: (req) => req.rawBody === '',
  }));
  routes.push({
    id: 'theme.language-user', method: 'GET', path: '/v7.0/users/2', query: {}, body: null,
    headers: { authorization: 'Bearer fixture-access-2' }, min: 2, max: 2,
    response: () => ({ json: ok({ user: userRows[2] }, { path_params: [2] }) }),
  });
  for (const [index, id] of [2, 1].entries()) {
    routes.push({
      id: `theme.language-${id}`, method: 'PUT', path: '/v7.0/users/2', query: {},
      headers: { authorization: 'Bearer fixture-access-2' },
      body: { user: { language: id } }, min: 1, max: 1,
      after: index ? ['theme.language-2'] : [],
      match: () => state.languageChanges === index,
      response: () => {
        assert.equal(userRows[2].language.id, index ? 2 : 1);
        state.languageChanges++;
        userRows[2].language = resourceRow(id, { code: id === 2 ? 'cs' : 'en', label: id === 2 ? 'Česky' : 'English' });
        return { json: ok({ user: userRows[2] }, { path_params: [2] }) };
      },
    });
  }
  return {
    fixtures, state, routes,
    session: {
      faviconMax: 20, identities: [fixtures.user, fixtures.admin], userRows,
      actionsByRole: { anonymous: publicActions, user: actions, admin: actions },
    },
  };
}

module.exports = { theme };
