import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, copyFileSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { buildSurgeonPrompt } from '../src/crew.mjs';

const CREW = new URL('../src/crew.mjs', import.meta.url).pathname;
const FIXTURE = new URL('../fixtures/sonar-issues.json', import.meta.url).pathname;

/**
 * Run the crew CLI in an isolated temp working dir.
 * The crew writes night-watch.state.json / run-log.jsonl / reports/ relative to
 * cwd, so a fresh temp dir keeps every run clean and independent.
 */
function runCrew(cwd, args) {
  return execFileSync(process.execPath, [CREW, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

/** Read a JSON state file, throwing on failure. */
function readState(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function setupIsolatedWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'night-watch-crew-'));
  try {
    // Fixture lives at the repo root; copy it in so the temp dir is self-contained.
    copyFileSync(FIXTURE, join(dir, 'sonar-issues.json'));
    writeFileSync(
      join(dir, 'night-watch.config.json'),
      JSON.stringify({
        sonarProjectKey: 'night-watch-demo',
        testCommand: 'node --test',
        caps: { diffSizeCap: 1024, protectedPaths: [] }
      }),
      'utf8'
    );
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return dir;
}

test('regression: two consecutive dry-runs on the fixture do not crash (resume from mid-flight states)', () => {
  const dir = setupIsolatedWorkspace();
  const dryArgs = ['--fixture', 'sonar-issues.json', '--dry-run'];
  const stateFile = join(dir, 'night-watch.state.json');

  try {
    // First run completes cleanly.
    const first = runCrew(dir, dryArgs);
    assert.match(first, /Crew Complete/);
    assert.ok(existsSync(stateFile), 'state file should exist after first run');

    // Simulate a "pull-the-plug" leave-behind: force one ticket into a
    // mid-flight (TESTING) state, exactly as a killed run would leave it.
    const state = readState(stateFile);
    state.tickets['AW7vX2h4kQ1z9a8LmNpQr'] = {
      ...(state.tickets['AW7vX2h4kQ1z9a8LmNpQr'] || {}),
      state: 'TESTING'
    };
    writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');

    // Second run must not crash even though a ticket was left mid-flight.
    const second = runCrew(dir, dryArgs);
    assert.match(second, /Crew Complete/);

    // Every ticket must end in a non-mid-flight state after the clean run.
    const finalState = readState(stateFile);
    for (const t of Object.values(finalState.tickets)) {
      assert.ok(
        ['QUEUED', 'ACCEPTED', 'REJECTED', 'QUARANTINED'].includes(t.state),
        `unexpected mid-flight state ${t.state} after clean second run`
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: a FIXING ticket left by a killed run is reset to QUEUED and reprocessed without crashing', () => {
  const dir = setupIsolatedWorkspace();
  const stateFile = join(dir, 'night-watch.state.json');

  try {
    // Simulate a prior run that left a ticket mid-flight in FIXING.
    writeFileSync(
      stateFile,
      JSON.stringify({
        lastCheckpoint: new Date().toISOString(),
        tickets: {
          'AW7vX2h4kQ1z9a8LmNpQr': {
            state: 'FIXING',
            retryCount: 1,
            key: 'AW7vX2h4kQ1z9a8LmNpQr',
            severity: 'BLOCKER',
            type: 'BUG',
            message: 'Change this condition',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        }
      }),
      'utf8'
    );

    // A run over this state must reset the mid-flight ticket and complete.
    const output = runCrew(dir, ['--fixture', 'sonar-issues.json', '--dry-run']);
    assert.match(output, /Crew Complete/);

    const finalState = readState(stateFile);
    const ticket = finalState.tickets['AW7vX2h4kQ1z9a8LmNpQr'];
    assert.ok(ticket, 'ticket should exist after run');
    assert.equal(ticket.state, 'QUEUED', 'mid-flight ticket must be reset to QUEUED');
    assert.equal(ticket.retryCount, 1, 'retry budget must be preserved across reset');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildSurgeonPrompt includes rule, stripped file path and line', () => {
  const prompt = buildSurgeonPrompt({
    rule: 'javascript:S3649',
    component: 'acme-web:src/auth/login.js',
    line: 42,
    severity: 'BLOCKER',
    type: 'BUG',
    message: 'Change this condition'
  });
  assert.match(prompt, /javascript:S3649/);
  // The "<project>:" prefix must be stripped from the component path.
  assert.match(prompt, /src\/auth\/login\.js/);
  assert.doesNotMatch(prompt, /acme-web:src\/auth\/login\.js/);
  assert.match(prompt, /Line: 42/);
  // Constraints are present.
  assert.match(prompt, /smallest fix/);
  assert.match(prompt, /Do not commit/);
});

test('CLI --max-tickets 2 on a dry-run fixture outputs Processed: 2', () => {
  const dir = setupIsolatedWorkspace();
  try {
    const output = runCrew(dir, [
      '--fixture', 'sonar-issues.json',
      '--dry-run',
      '--max-tickets', '2'
    ]);
    assert.match(output, /Processed: 2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: a REJECTED ticket from a previous run is requeued to QUEUED with retryCount preserved, not crashed', () => {
  const dir = setupIsolatedWorkspace();
  const stateFile = join(dir, 'night-watch.state.json');

  try {
    // Seed a fixture ticket left REJECTED (retryCount 1) by an earlier run.
    writeFileSync(
      stateFile,
      JSON.stringify({
        lastCheckpoint: new Date().toISOString(),
        tickets: {
          'AW7vX2h4kQ1z9a8LmNpQr': {
            state: 'REJECTED',
            retryCount: 1,
            key: 'AW7vX2h4kQ1z9a8LmNpQr'
          }
        }
      }),
      'utf8'
    );

    // A dry-run over this state must not crash on REJECTED -> FIXING.
    const output = runCrew(dir, ['--fixture', 'sonar-issues.json', '--dry-run']);
    assert.match(output, /Crew Complete/);

    const finalState = readState(stateFile);
    const ticket = finalState.tickets['AW7vX2h4kQ1z9a8LmNpQr'];
    assert.ok(ticket, 'ticket should exist after run');
    assert.equal(ticket.state, 'QUEUED', 'previously rejected ticket must end back QUEUED');
    assert.equal(ticket.retryCount, 1, 'retry budget must be preserved across the requeue');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('report: a fresh crew run has no pull-the-plug banner while a resumed run does', () => {
  // Fresh run: an empty temp workspace has no state file, so the run creates
  // one from scratch. The report must NOT show the resume banner.
  const freshDir = setupIsolatedWorkspace();
  try {
    runCrew(freshDir, ['--fixture', 'sonar-issues.json', '--dry-run']);
    const freshReport = readFileSync(join(freshDir, 'reports', 'morning-report.md'), 'utf8');
    assert.equal(
      freshReport.includes('Pull-the-plug resume detected'),
      false,
      'a fresh clean run must not show the pull-the-plug banner'
    );
  } finally {
    rmSync(freshDir, { recursive: true, force: true });
  }

  // Resumed run: seed a state file with existing tickets from a previous run,
  // then re-run. The report must show the resume banner.
  const resumedDir = setupIsolatedWorkspace();
  try {
    writeFileSync(
      join(resumedDir, 'night-watch.state.json'),
      JSON.stringify({
        lastCheckpoint: new Date().toISOString(),
        tickets: {
          'AW7vX2h4kQ1z9a8LmNpQr': {
            state: 'QUEUED',
            retryCount: 0,
            key: 'AW7vX2h4kQ1z9a8LmNpQr',
            severity: 'BLOCKER',
            type: 'BUG',
            message: 'Change this condition',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        }
      }),
      'utf8'
    );
    runCrew(resumedDir, ['--fixture', 'sonar-issues.json', '--dry-run']);
    const resumedReport = readFileSync(join(resumedDir, 'reports', 'morning-report.md'), 'utf8');
    assert.match(resumedReport, /Pull-the-plug resume detected/, 'a resumed run must show the pull-the-plug banner');
  } finally {
    rmSync(resumedDir, { recursive: true, force: true });
  }
});
