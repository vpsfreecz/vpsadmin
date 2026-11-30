const { resourceRow } = require('./http.cjs');

// Synthetic local IDs are stable (admin=1, user=2), distinct from API-spec seed
// database IDs. Levels/profile match the captured real admin/user roles.
// Synthetic local identities shared only by the browser scenarios. The real
// protocol suite uses real seeded API users instead of these fixed tokens.
function accounts() {
  return {
    admin: { id: 1, username: 'fixture-admin', password: 'fixture-admin-password', level: 99, profile: 'admin' },
    user: { id: 2, username: 'fixture-user', password: 'fixture-user-password', level: 1, profile: 'user' },
  };
}

function apiUser(account, overrides = {}) {
  return resourceRow(account.id, {
    login: account.username,
    full_name: account.username,
    email: `${account.username}@example.test`,
    level: account.level,
    preferred_session_length: 1200,
    time_zone: 'UTC',
    language: resourceRow(1, { code: 'en', label: 'English' }),
    ...overrides,
  });
}

module.exports = { accounts, apiUser };
