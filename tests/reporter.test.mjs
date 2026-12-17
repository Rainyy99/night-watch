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
