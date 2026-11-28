const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getReleasePlan } = require('./release-policy.cjs');
test('stable releases cannot overwrite existing tags or regress the stable version', () => {
  assert.equal(getReleasePlan('2.4.0', ['v2.4.0']).shouldPublish, false);
  assert.equal(getReleasePlan('2.3.9', ['v2.4.0']).shouldPublish, false);
  assert.equal(getReleasePlan('2.5.0', ['v2.4.0']).shouldPublish, true);
});
test('test releases use a distinct version and never become latest stable', () => {
  assert.throws(() => getReleasePlan('2.5.0', [], true), /distinct/);
  const plan = getReleasePlan('2.5.0-rc.1', ['v2.4.0'], true);
  assert.equal(plan.isPrerelease, true);
  assert.equal(plan.tag, 'v2.5.0-rc.1');
  assert.equal(getReleasePlan('2.5.0-rc.1', [plan.tag], true).shouldPublish, false);
});
