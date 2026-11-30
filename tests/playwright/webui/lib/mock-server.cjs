const fs = require('node:fs');
const { createFixtureServer } = require('./mock-api.cjs');
const scenarios = require('./mock/scenarios/index.cjs');

const controlToken = fs.readFileSync(process.env.VPSADMIN_FIXTURE_TOKEN_FILE, 'utf8').trim();
const server = createFixtureServer({ scenarios, controlToken });
function recordPending() {
  const state = server.fixtureState();
  if (state) process.stdout.write(`${JSON.stringify({ fixtureInterrupted: state })}\n`);
}
process.on('SIGTERM', () => { recordPending(); server.close(() => process.exit(0)); });
process.on('SIGINT', () => { recordPending(); server.close(() => process.exit(0)); });
server.listen(Number(process.env.VPSADMIN_FIXTURE_PORT || '18990'), '127.0.0.1');
