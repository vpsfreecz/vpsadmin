const fs = require('fs');
const mockFixtures = {};

function readFixtures() {
  if (process.env.VPSADMIN_WEBUI_MOCK === '1') return mockFixtures;
  const file = process.env.VPSADMIN_WEBUI_FIXTURES;

  if (!file) {
    throw new Error('VPSADMIN_WEBUI_FIXTURES is not set');
  }

  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function replaceMockFixtures(fixtures) {
  if (process.env.VPSADMIN_WEBUI_MOCK !== '1') throw new Error('Mock journey requires the mock browser target');
  for (const key of Object.keys(mockFixtures)) delete mockFixtures[key];
  Object.assign(mockFixtures, fixtures);
}

module.exports = {
  readFixtures,
  replaceMockFixtures,
};
