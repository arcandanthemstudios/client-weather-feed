/** Check the native collector schedule, not the separate report automations. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const workflow = read('.github/workflows/weather.yml');

test('only external dispatch and maintenance pushes start the collector; no native schedule', () => {
  assert.doesNotMatch(workflow, /^  schedule:/m);
  assert.doesNotMatch(workflow, /^\s*- cron:/m);
  assert.match(workflow, /^  workflow_dispatch:/m);
  assert.match(workflow, /^  push:/m);
});

test('reference workflow stays identical to the active workflow', () => {
  assert.equal(read('WORKFLOW.yml'), workflow);
});

test('collector retains evidence receipts and validation instead of relaxing readiness', () => {
  assert.match(workflow, /npm test/);
  assert.match(workflow, /python3 -m unittest discover/);
  assert.match(workflow, /run: node src\/collection-receipt\.mjs/);
  assert.match(workflow, /name: collector-evidence/);
  assert.match(workflow, /cancel-in-progress: false/);
});
