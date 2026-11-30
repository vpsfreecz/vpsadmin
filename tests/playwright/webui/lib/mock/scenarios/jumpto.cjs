const { accounts } = require('../accounts.cjs');
const { ok, resourceRow } = require('../http.cjs');

// These are the three authored search responses consumed by the original PHP
// browser assertions. Real heterogeneous joins/authorization remain API specs.
function jumpto() {
  const identity = accounts();
  const fixtures = {
    ...identity,
    transactionChain: { id: 701 },
    jumpto: {
      textSearch: 'webui-search', ipSearch: '198.51.100.31',
      user: { id: 31, login: 'webui-search-user' },
      vps: { id: 41, hostname: 'webui-search-vps' },
      dnsZone: { id: 51, name: 'webui-search.example.test.' },
      network: { id: 61, cidr: '198.51.100.0/24' },
      ipAddress: { id: 71, addr: '198.51.100.31' },
      export: { id: 81 },
    },
  };
  const row = (resource, id, attribute, value) => resourceRow(id, { resource, attribute, value }, []);
  const searches = [
    ['text', fixtures.jumpto.textSearch, [
      row('User', 31, 'login', fixtures.jumpto.user.login),
      row('Vps', 41, 'hostname', fixtures.jumpto.vps.hostname),
      row('DnsZone', 51, 'name', fixtures.jumpto.dnsZone.name),
    ]],
    ['address', fixtures.jumpto.ipSearch, [
      row('Network', 61, 'address', fixtures.jumpto.network.cidr),
      row('IpAddress', 71, 'address', fixtures.jumpto.ipAddress.addr),
      row('Export', 81, 'address', fixtures.jumpto.ipAddress.addr),
    ]],
    ['chain', '701', [row('TransactionChain', 701, 'id', '701')]],
  ];
  return {
    fixtures,
    session: { faviconMax: 4, identities: Object.values(identity), actionsByRole: { admin: { cluster: ['search'] }, user: {}, anonymous: {} } },
    state: {},
    routes: searches.map(([id, value, rows]) => ({
      id: `search-${id}`, method: 'POST', path: '/v7.0/cluster/search',
      body: { cluster: { value } }, headers: { authorization: 'Bearer fixture-access-1' },
      response: { json: ok({ clusters: rows }) },
      // No route accepts another query, and no fourth/admin-denied search can
      // mutate state or disappear behind an empty successful fallback.
      min: 1, max: 1,
    })),
  };
}

module.exports = { jumpto };
