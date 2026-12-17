import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { scout, rankIssues, loadFixture, getIssueSummary } from '../src/scout.mjs';

/** Write a temp fixture file, return a cleanup fn. */
function tempFixture(contents) {
  const dir = mkdtempSync(join(tmpdir(), 'night-watch-scout-'));
  const file = join(dir, 'issues.json');
  writeFileSync(file, JSON.stringify(contents), 'utf8');
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('rankIssues blends the 5-fixture mix (BLOCKER > CRITICAL > MAJOR > MINOR > INFO)', () => {
  const issues = [
    { severity: 'MINOR', type: 'CODE_SMELL' },
    { severity: 'CRITICAL', type: 'VULNERABILITY' },
    { severity: 'INFO', type: 'CODE_SMELL' },
    { severity: 'BLOCKER', type: 'BUG' },
    { severity: 'MAJOR', type: 'CODE_SMELL' }
  ].map((x, i) => ({ ...x, key: `T${i}` }));

  const ranked = rankIssues(issues);
  assert.deepEqual(
    ranked.map(i => i.severity),
    ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO']
  );
});

test('rankIssues sorts by severity then type (BUG before VULNERABILITY)', () => {
  const issues = [
    { severity: 'CRITICAL', type: 'VULNERABILITY', key: 'T1' },
    { severity: 'CRITICAL', type: 'BUG', key: 'T2' },
    { severity: 'MAJOR', type: 'CODE_SMELL', key: 'T3' }
  ];
  const ranked = rankIssues(issues);
  assert.deepEqual(
    ranked.map(i => i.key),
    ['T2', 'T1', 'T3']
  );
});

test('scout loads the fixture file and ranks by severity', async () => {
  const fixture = tempFixture({
    total: 3,
    issues: [
      { key: 'K1', severity: 'INFO', type: 'CODE_SMELL' },
      { key: 'K2', severity: 'BLOCKER', type: 'BUG' },
      { key: 'K3', severity: 'MAJOR', type: 'CODE_SMELL' }
    ]
  });
  try {
    const issues = await scout('acme', { fixture: fixture.file });
    assert.deepEqual(
      issues.map(i => i.key),
      ['K2', 'K3', 'K1']
    );
  } finally {
    fixture.cleanup();
  }
});

test('loadFixture accepts a bare array as well as the {issues} envelope', async () => {
  const bare = tempFixture([
    { key: 'A', severity: 'MINOR', type: 'CODE_SMELL' }
  ]);
  try {
    const issues = loadFixture(bare.file);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].key, 'A');
  } finally {
    bare.cleanup();
  }
});

test('loadFixture throws a descriptive error on a bad file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'night-watch-scout-bad-'));
  try {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, 'not json at all', 'utf8');
    assert.throws(() => loadFixture(bad), /Failed to load fixture/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getIssueSummary counts severities and exposes the top issue', () => {
  const summary = getIssueSummary([
    { severity: 'BLOCKER', type: 'BUG' },
    { severity: 'BLOCKER', type: 'BUG' },
    { severity: 'CRITICAL', type: 'VULNERABILITY' }
  ]);
  assert.equal(summary.total, 3);
  assert.deepEqual(summary.counts, {
    BLOCKER: 2,
    CRITICAL: 1,
    MAJOR: 0,
    MINOR: 0,
    INFO: 0
  });
  assert.equal(summary.topIssue.severity, 'BLOCKER');
});
