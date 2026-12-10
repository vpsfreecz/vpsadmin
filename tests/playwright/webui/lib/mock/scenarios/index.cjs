// Scenario factories are explicit, domain-owned request contracts. They must
// not grow a generic API or provide a successful unknown-request fallback.
const assert = require('node:assert/strict');
const { withSession } = require('../session.cjs');
const factories = {
  auth: require('./auth.cjs').auth,
  theme: require('./theme.cjs').theme,
  'users-self-service': require('./users-self-service.cjs').usersSelfService,
  'users-admin': require('./users-admin.cjs').usersAdmin,
  jumpto: require('./jumpto.cjs').jumpto,
  storage: require('./storage.cjs').storage,
  'navigation-readonly': require('./navigation-readonly.cjs').navigationReadonly,
  transactions: require('./transactions.cjs').transactions,
  'incident-escalation': require('./incident-escalation.cjs').incidentEscalation,
  'support-pages': require('./support-pages.cjs').supportPages,
  'security-advisories': require('./security-advisories.cjs').securityAdvisories,
  'misc-pages': require('./misc-pages.cjs').miscPages,
  'admin-cluster': require('./admin-cluster.cjs').adminCluster,
  userns: require('./userns.cjs').userns,
  'vps-lifecycle': require('./vps-lifecycle.cjs').vpsLifecycle,
  'vps-user-core': require('./vps-user-core.cjs').vpsUserCore,
  'vps-user-ops': require('./vps-user-ops.cjs').vpsUserOps,
  'vps-admin-core': require('./vps-admin-core.cjs').vpsAdminCore,
  'vps-admin-ops': require('./vps-admin-ops.cjs').vpsAdminOps,
  'networking-dns-networking': () => require('./networking-dns.cjs').networkingDns('networking'),
  'networking-dns-dns': () => require('./networking-dns.cjs').networkingDns('dns'),
};
module.exports = Object.fromEntries(Object.entries(factories).map(([name, factory]) => [name, async () => {
  const definition = withSession(await factory());
  if (name === 'transactions') {
    const owning = definition.routes.filter((route) => route.id === 'transaction.chains');
    const sidebar = definition.routes.filter((route) => route.id === 'session.sidebar');
    assert.equal(owning.length, 1);
    assert.equal(sidebar.length, 1);
    for (const route of [owning[0], sidebar[0]]) {
      assert.equal(route.method, 'GET');
      assert.equal(route.path, '/v7.0/transaction_chains');
    }
    assert.equal(typeof owning[0].match, 'function');
    assert.equal(sidebar[0].match, undefined);
    sidebar[0].match = owning[0].match;
  }
  return definition;
}]));
