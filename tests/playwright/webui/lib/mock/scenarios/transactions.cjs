const assert = require('node:assert/strict');
const { ok, resourceRow } = require('../http.cjs');
const { readonlyOverview, queryFields, stamp } = require('./navigation-readonly.cjs');

function transactions() {
  const base = readonlyOverview();
  const { fixtures, node, userRows } = base;
  const session = resourceRow(801, { label: 'Read-only transaction session' });
  fixtures.transactions = { userSession: session, states: {} };
  const rows = {};
  for (const [index, state] of ['queued', 'done', 'rollbacking', 'failed'].entries()) {
    const chain = { id: 810 + index, name: `webui-transaction-${state}`, label: 'New login', state, progress: state === 'done' ? 1 : 0,
      transactionId: 820 + index, transactionType: 3, transactionLabel: 'New login', transactionDone: 'done', transactionSuccess: 1,
      fixture: `transaction-${state}-fixture` };
    fixtures.transactions.states[state] = chain;
    rows[chain.id] = resourceRow(chain.id, { name: chain.name, label: chain.label, state, size: 1, progress: chain.progress, created_at: stamp,
      concerns: { type: 'affect', objects: [['User', 2]] }, user: userRows[2], user_session: session });
  }
  const requestIdentity = (request) => {
    const token = request.headers.authorization?.replace(/^Bearer /, '') || request.headers['x-haveapi-oauth2-token'];
    assert.ok(token === 'fixture-access-1' || token === 'fixture-access-2', 'Transaction read requires a declared identity');
    return token === 'fixture-access-1' ? 1 : 2;
  };
  const chainWire = (row, request) => {
    if (requestIdentity(request) === 1) return row;
    const { user, ...member } = row;
    return member;
  };
  const localize = (row, request) => {
    if (row.id === fixtures.transactions.layout.id) return chainWire(row, request);
    const czech = request.headers['accept-language']?.startsWith('cs');
    return { ...chainWire(row, request), label: czech ? 'Nové přihlášení' : 'New login',
      concerns: { ...row.concerns, labels: { User: czech ? 'Uživatel' : 'User' } } };
  };
  const sidebarRows = [
    resourceRow(8120459501234567, {
      name: 'webui-transaction-layout',
      label: 'Layout preview <draft> ' + 'UnbrokenAction'.repeat(12),
      state: 'done', size: 1, progress: 1, created_at: stamp, user: userRows[2],
      concerns: { type: 'affect', objects: [['Dataset', 6]], labels: { Dataset: 'UnbrokenObject'.repeat(12) } },
    }),
    resourceRow(81204591, {
      name: 'webui-transaction-transformation',
      label: 'Move account',
      state: 'queued', size: 2, progress: 1, created_at: stamp, user: userRows[2],
      concerns: { type: 'transform', objects: [['User', 2], ['User', 3]] },
    }),
    rows[813], rows[811], rows[810],
  ];
  fixtures.transactions.layout = { id: sidebarRows[0].id, label: sidebarRows[0].label, transformId: sidebarRows[1].id };
  const actions = { ...base.actions, node: [...base.actions.node, 'index'], user: ['show'], user_session: ['show'], transaction_chain: ['index', 'show'], transaction: ['index', 'show'] };
  const routes = [...base.routes,
    { id: 'transaction.nodes', method: 'GET', path: '/v7.0/nodes', min: 1, max: 18, response: { json: ok({ nodes: [node] }) } },
    { id: 'transaction.chains', method: 'GET', path: '/v7.0/transaction_chains', min: 8, max: 80,
      match: (req) => requestIdentity(req),
      query: queryFields('transaction_chain', { limit: [10, 25], state: ['queued', 'done', 'rollbacking', 'failed'],
        name: Object.values(fixtures.transactions.states).map((chain) => chain.name), class_name: 'User', row_id: 2, user: 2, user_session: session.id }, ['user']),
      response: (req) => {
        const name = req.query['transaction_chain[name]'];
        const selected = name ? Object.values(rows).filter((row) => row.name === name) : (
          req.query['transaction_chain[limit]'] === '10' ? sidebarRows : [rows[811]]
        );
        return { json: ok({ transaction_chains: selected.map((row) => localize(row, req)) }, { total_count: selected.length }) };
      } },
  ];
  routes.push({ id: 'transaction.language-user', method: 'GET', path: '/v7.0/users/2',
    headers: { authorization: 'Bearer fixture-access-2' }, min: 4, max: 4,
    response: () => ({ json: ok({ user: userRows[2] }, { path_params: [2] }) }) });
  for (const [index, languageId] of [2, 1, 2, 1].entries()) {
    const language = resourceRow(languageId, languageId === 2 ? { code: 'cs', label: 'Česky' } : { code: 'en', label: 'English' });
    routes.push({ id: `transaction.language-${index}`, method: 'PUT', path: '/v7.0/users/2',
      headers: { authorization: 'Bearer fixture-access-2' }, body: { user: { language: languageId } }, min: 1, max: 1,
      after: index ? [`transaction.language-${index - 1}`] : [], response: () => {
        userRows[2].language = language;
        return { json: ok({ user: userRows[2] }, { path_params: [2] }) };
      } });
  }
  for (const fixture of Object.values(fixtures.transactions.states)) {
    const row = rows[fixture.id];
    const transaction = resourceRow(fixture.transactionId, { created_at: stamp, started_at: stamp, finished_at: stamp,
      depends_on: null, done: fixture.transactionDone, success: fixture.transactionSuccess, user: userRows[2],
      node, vps: null, transaction_chain: row, name: 'user_new_login', label: fixture.transactionLabel,
      type: fixture.transactionType, priority: 10, urgent: false, input: JSON.stringify({ fixture: fixture.fixture }), output: JSON.stringify({ fixture: fixture.fixture }) });
    const transactionWire = (request) => {
      if (requestIdentity(request) === 1) return transaction;
      const { user, type, urgent, priority, input, output, ...member } = transaction;
      return { ...member, transaction_chain: chainWire(transaction.transaction_chain, request) };
    };
    routes.push(
      { id: `chain-${fixture.id}`, method: 'GET', path: `/v7.0/transaction_chains/${fixture.id}`,
        match: (req) => requestIdentity(req),
        query: queryFields('transaction_chain', {}, ['user,user_session']), min: 1, max: 8,
        response: (req) => ({ json: ok({ transaction_chain: localize(row, req) }, { path_params: [row.id] }) }) },
      { id: `transactions-${fixture.id}`, method: 'GET', path: '/v7.0/transactions',
        query: queryFields('transaction', { limit: 100, transaction_chain: fixture.id, node: node.id, type: fixture.transactionType, done: fixture.transactionDone, success: fixture.transactionSuccess }, ['user,node']),
        match: (req) => requestIdentity(req) && req.query['transaction[transaction_chain]'] === String(fixture.id), min: 1, max: 8,
        response: (req) => ({ json: ok({ transactions: [transactionWire(req)] }, { total_count: 1 }) }) },
      { id: `transaction-${fixture.transactionId}`, method: 'GET', path: `/v7.0/transactions/${fixture.transactionId}`,
        match: (req) => requestIdentity(req),
        query: queryFields('transaction', {}, ['user,node']), min: fixture.state === 'done' ? 1 : 0, max: 8,
        response: (req) => ({ json: ok({ transaction: transactionWire(req) }, { path_params: [transaction.id] }) }) },
    );
  }
  return { fixtures, routes, session: { faviconMax: 5, identities: [fixtures.admin, fixtures.user], userRows, actionsByRole: { admin: actions, user: { ...actions, user: ['show', 'update'], language: ['index', 'show'] } } } };
}

module.exports = { transactions };
