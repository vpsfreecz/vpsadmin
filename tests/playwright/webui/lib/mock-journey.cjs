const { MockController, teardownError } = require('./mock-controller.cjs');
const { replaceMockFixtures } = require('./fixtures.cjs');

// A whole-file journey keeps scenario data across fresh browser contexts. Its
// control request context is manually owned: Playwright disposes the built-in
// test-scoped request fixture when a beforeAll hook finishes.
function mockJourney(test, name) {
  let request;
  let controller;
  let started = false;
  test.beforeAll(async ({ playwright }) => {
    request = await playwright.request.newContext();
    controller = new MockController(request);
    replaceMockFixtures(await controller.begin(name));
    started = true;
  });
  test.afterAll(async () => {
    const failures = [];
    try {
      if (started) await controller.verify();
    } catch (error) {
      failures.push({ phase: 'verify', error });
    } finally {
      replaceMockFixtures({});
      try { await request?.dispose(); } catch (error) { failures.push({ phase: 'dispose', error }); }
    }
    if (failures.length) throw teardownError(failures);
  });
}

module.exports = { mockJourney };
