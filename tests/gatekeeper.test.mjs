import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { gatekeeper, decideVerdict, runTests } from '../src/gatekeeper.mjs';

test('decideVerdict ACCEPTs when tests pass and gate is OK', () => {
  const v = decideVerdict({ success: true }, 'OK');
  assert.equal(v.verdict, 'ACCEPTED');
  assert.equal(v.sonarStatus, 'OK');
});

test('decideVerdict ACCEPTs when tests pass and gate is WARN', () => {
  const v = decideVerdict({ success: true }, 'WARN');
  assert.equal(v.verdict, 'ACCEPTED');
});

test('decideVerdict REJECTs when tests pass but gate is ERROR', () => {
  const v = decideVerdict({ success: true }, 'ERROR');
  assert.equal(v.verdict, 'REJECTED');
  assert.match(v.reason, /quality gate failed/);
});

test('decideVerdict REJECTs when tests fail even if gate is OK', () => {
  const v = decideVerdict({ success: false, error: 'boom' }, 'OK');
  assert.equal(v.verdict, 'REJECTED');
  assert.match(v.reason, /Tests failed/);
});

test('decideVerdict REJECTs when no quality gate result is available', () => {
  const v = decideVerdict({ success: true }, null);
  assert.equal(v.verdict, 'REJECTED');
  assert.match(v.reason, /No quality gate result/);
});

test('gatekeeper integrates injected runner + gate (tests pass, gate WARN => ACCEPTED)', async () => {
  const result = await gatekeeper('T1', 'echo pass', 'acme', {
    runTestsFn: async () => ({ success: true }),
    qualityGateFn: async () => 'WARN'
  });
  assert.equal(result.verdict, 'ACCEPTED');
  assert.equal(result.sonarStatus, 'WARN');
});

test('gatekeeper propagates failing tests through the pipeline', async () => {
  const result = await gatekeeper('T2', 'echo fail', 'acme', {
    runTestsFn: async () => ({ success: false, error: 'test failed' }),
    qualityGateFn: async () => 'OK'
  });
  assert.equal(result.verdict, 'REJECTED');
  assert.equal(result.testResult.success, false);
});

test('gatekeeper dry-run skips both test execution and gate check', async () => {
  let testRan = false;
  let gateRan = false;
  const result = await gatekeeper('T3', 'echo hi', 'acme', {
    dryRun: true,
    runTestsFn: async () => { testRan = true; return { success: true }; },
    qualityGateFn: async () => { gateRan = true; return 'OK'; }
  });
  assert.equal(result.verdict, 'ACCEPTED');
  assert.equal(result.dryRun, true);
  assert.equal(testRan, false);
  assert.equal(gateRan, false);
});

test('gatekeeper runs the real command in options.cwd, not the crew cwd', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'night-watch-gatekeeper-cwd-'));
  try {
    // Real runTests path writes marker.txt into the provided cwd.
    const markerPath = join(cwd, 'marker.txt');
    const cmd = `node -e "require('fs').writeFileSync(require('path').join(process.cwd(), 'marker.txt'), 'here')"`;
    const result = await gatekeeper('T4', cmd, 'acme', {
      cwd,
      qualityGateFn: async () => 'OK'
    });

    assert.equal(result.verdict, 'ACCEPTED');
    assert.equal(result.sonarStatus, 'OK');
    assert.equal(existsSync(markerPath), true, 'marker.txt must be written in options.cwd');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
