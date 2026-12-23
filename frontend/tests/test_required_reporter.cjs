const assert = require('node:assert/strict');
const { test } = require('node:test');
const RequiredReporter = require('./e2e/required-reporter.cjs');

function resultFor(expectedStatus, status) {
  const reporter = new RequiredReporter();
  reporter.onBegin({}, { allTests: () => [1] });
  reporter.onTestEnd({ expectedStatus, titlePath: () => ['example'] }, { status });
  return reporter.onEnd();
}

test('required workflows accept a passing test', () => {
  assert.equal(resultFor('passed', 'passed'), undefined);
});

test('required workflows reject skips, expected failures and failures', (t) => {
  t.mock.method(console, 'error', () => {});
  for (const [expected, actual] of [['skipped', 'skipped'], ['failed', 'failed'], ['passed', 'failed']]) {
    assert.deepEqual(resultFor(expected, actual), { status: 'failed' });
  }
});

test('required workflows reject an empty selection', (t) => {
  t.mock.method(console, 'error', () => {});
  const reporter = new RequiredReporter();
  reporter.onBegin({}, { allTests: () => [] });
  assert.deepEqual(reporter.onEnd(), { status: 'failed' });
});

test('required workflows reject tests that never finish', (t) => {
  t.mock.method(console, 'error', () => {});
  const reporter = new RequiredReporter();
  reporter.onBegin({}, { allTests: () => [1] });
  assert.deepEqual(reporter.onEnd(), { status: 'failed' });
});
