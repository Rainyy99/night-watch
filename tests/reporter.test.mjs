import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { report } from '../src/reporter.mjs';

/** Build a representative report payload. */
function sampleData(overrides = {}) {
  return {
    startTime: Date.now() - 60000,
    endTime: Date.now(),
    runDuration: '1.0 minutes',
    tickets: [
      { state: 'ACCEPTED', severity: 'BLOCKER', key: 'AW7', message: 'Change this condition', fixResult: 'fixed in fix-AW7' },
      { state: 'REJECTED', severity: 'MAJOR', key: 'BX9', message: 'Complete the TODO', fixResult: 'N/A' },
      { state: 'QUARANTINED', severity: 'INFO', key: 'CY2', message: 'Trailing whitespace', fixResult: 'N/A' }
    ],
    ...overrides
  };
}

test('report writes both Markdown and HTML files into the report dir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'night-watch-report-'));
  try {
    const out = report({ ...sampleData(), reportDir: dir });
    assert.equal(out.markdownFile, join(dir, 'morning-report.md'));
    assert.equal(out.htmlFile, join(dir, 'dashboard.html'));

    const files = readdirSync(dir).sort();
    assert.deepEqual(files, ['dashboard.html', 'morning-report.md']);

    const md = readFileSync(out.markdownFile, 'utf8');
    const html = readFileSync(out.htmlFile, 'utf8');

    // Markdown contains every ticket's state and the summary line.
    assert.match(md, /Night Watch Morning Report/);
    for (const state of ['ACCEPTED', 'REJECTED', 'QUARANTINED']) {
      assert.match(md, new RegExp(state));
    }
    assert.match(md, /3 tickets processed/);

    // HTML is a dark-theme dashboard with a ticket table and a pull-the-plug note.
    assert.match(html, /<!DOCTYPE html>/);
    assert.match(html, /linear-gradient/);
    assert.match(html, /Night Watch Dashboard/);
    assert.match(html, /AW7/);
    assert.match(html, /Run Duration/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('report Fix Result shows branch name + diff stat when branchName is present instead of N/A', () => {
  const dir = mkdtempSync(join(tmpdir(), 'night-watch-report-branch-'));
  try {
    const out = report({
      ...sampleData({
        tickets: [
          { state: 'ACCEPTED', severity: 'BLOCKER', key: 'AW7', message: 'Change this condition', fixResult: 'fixed in fix-AW7' },
          { state: 'ACCEPTED', severity: 'MAJOR', key: 'BX9', message: 'Complete the TODO', branchName: 'fix-BX9', diffStat: { additions: 27, deletions: 23, changes: 50 } },
          { state: 'REJECTED', severity: 'INFO', key: 'CY2', message: 'Trailing whitespace', branchName: 'fix-CY2' }
        ]
      }),
      reportDir: dir
    });

    const md = readFileSync(out.markdownFile, 'utf8');
    const html = readFileSync(out.htmlFile, 'utf8');

    // Branch + diff stat rendered in both Markdown and HTML.
    assert.match(md, /fix-BX9 \(\+27\/-23\)/);
    assert.match(html, /fix-BX9 \(\+27\/-23\)/);
    // A branch without diff stat still shows the branch (not N/A).
    assert.match(md, /fix-CY2/);
    assert.match(html, /fix-CY2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('report Fix Result escapes pipe characters in the Markdown table cell', () => {
  const dir = mkdtempSync(join(tmpdir(), 'night-watch-report-pipe-'));
  try {
    const out = report({
      ...sampleData({
        tickets: [
          { state: 'ACCEPTED', severity: 'BLOCKER', key: 'AW7', message: 'Change this condition', branchName: 'fix-AW7', diffStat: { additions: 1, deletions: 0, changes: 1 } },
          { state: 'REJECTED', severity: 'MAJOR', key: 'BX9', message: 'Complete the TODO', fixResult: 'pipe|inresult' }
        ]
      }),
      reportDir: dir
    });

    const md = readFileSync(out.markdownFile, 'utf8');
    // Pipes inside the Fix Result value are escaped so the table stays intact.
    assert.match(md, /pipe\\|inresult/);
    assert.match(md, /fix-AW7 \(\+1\/-0\)/);
    // The raw pipe would break the table cell; an unescaped occurrence must not
    // sit directly on a Fix Result row.
    assert.doesNotMatch(md, /\| pipe\|inresult \|/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('report Fix Result falls back to N/A when neither fixResult nor branchName exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'night-watch-report-na-'));
  try {
    const out = report({
      ...sampleData({
        tickets: [
          { state: 'QUEUED', severity: 'INFO', key: 'ZZ9', message: 'No metadata yet' }
        ]
      }),
      reportDir: dir
    });

    const md = readFileSync(out.markdownFile, 'utf8');
    // The Fix Result cell for a metadata-less ticket shows 'N/A'.
    assert.match(md, /ZZ9 \| No metadata yet\.\.\. \| N\/A \|/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('report surfaces a pull-the-plug resume note when provided', () => {
  const dir = mkdtempSync(join(tmpdir(), 'night-watch-report-ptp-'));
  try {
    const out = report({ ...sampleData({ pullThePlug: new Date().toISOString() }), reportDir: dir });
    const md = readFileSync(out.markdownFile, 'utf8');
    assert.match(md, /Pull-the-plug resume detected/);
    const html = readFileSync(out.htmlFile, 'utf8');
    assert.match(html, /Pull-the-plug resume detected/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('report handles an empty ticket list without crashing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'night-watch-report-empty-'));
  try {
    const out = report({ ...sampleData({ tickets: [] }), reportDir: dir });
    const md = readFileSync(out.markdownFile, 'utf8');
    assert.match(md, /0 tickets processed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
