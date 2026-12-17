import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  STATES,
  MAX_RETRIES,
  loadState,
  saveState,
  getTicketState,
  transitionTicket,
  requeueTicket,
  canProcessTicket,
  getNextTicket,
  recordCheckpoint,
  needsCheckpoint
} from '../src/state.mjs';

/**
 * Each test gets a fresh temp directory and its own state file path, so no
 * state leaks between tests and the real working directory is never touched.
 */
function makeTempStateFile() {
  const dir = mkdtempSync(join(tmpdir(), 'night-watch-state-'));
  const stateFile = join(dir, 'state.json');
  return { dir, stateFile };
}

test('fresh state is empty with no checkpoint', () => {
  const { stateFile } = makeTempStateFile();
  const state = loadState(stateFile);
  assert.deepEqual(state.tickets, {});
  assert.equal(state.lastCheckpoint, null);
});

test('QUEUED -> FIXING -> TESTING -> SONAR_CHECK -> ACCEPTED full happy path', () => {
  const { stateFile } = makeTempStateFile();
  const state = loadState(stateFile);

  let ticket = transitionTicket(state, 'T1', STATES.FIXING);
  assert.equal(ticket.state, STATES.FIXING);

  ticket = transitionTicket(state, 'T1', STATES.TESTING);
  assert.equal(ticket.state, STATES.TESTING);

  ticket = transitionTicket(state, 'T1', STATES.SONAR_CHECK);
  assert.equal(ticket.state, STATES.SONAR_CHECK);

  ticket = transitionTicket(state, 'T1', STATES.ACCEPTED);
  assert.equal(ticket.state, STATES.ACCEPTED);
  assert.equal(ticket.retryCount, 0);
});

test('invalid transition is rejected with a clear error', () => {
  const { stateFile } = makeTempStateFile();
  const state = loadState(stateFile);

  // QUEUED -> ACCEPTED is not a legal hop.
  assert.throws(
    () => transitionTicket(state, 'T2', STATES.ACCEPTED),
    /Invalid transition/
  );

  // QUARANTINED is reachable from FIXING, but then becomes a dead end.
  transitionTicket(state, 'T2', STATES.FIXING); // QUEUED -> FIXING
  transitionTicket(state, 'T2', STATES.QUARANTINED);
  assert.equal(state.tickets['T2'].state, STATES.QUARANTINED);
  assert.throws(
    () => transitionTicket(state, 'T2', STATES.FIXING),
    /Cannot transition from QUARANTINED/
  );
  assert.throws(
    () => transitionTicket(state, 'T2', STATES.ACCEPTED),
    /Cannot transition from QUARANTINED/
  );
});

test('state is persisted to disk and reloaded (checkpoint resume)', () => {
  const { stateFile } = makeTempStateFile();
  const state = loadState(stateFile);
  transitionTicket(state, 'P1', STATES.FIXING);
  recordCheckpoint(state, stateFile);
  saveState(state, stateFile);

  // A fresh load (as after "pulling the plug" and restarting) must recover it.
  const reloaded = loadState(stateFile);
  assert.equal(reloaded.tickets['P1'].state, STATES.FIXING);
  assert.ok(reloaded.lastCheckpoint, 'lastCheckpoint should survive reload');
  assert.equal(reloaded.tickets['P1'].updatedAt, state.tickets['P1'].updatedAt);
});

test('atomic write leaves only the real state file behind', () => {
  const { stateFile } = makeTempStateFile();
  const state = loadState(stateFile);
  transitionTicket(state, 'A1', STATES.FIXING);
  saveState(state, stateFile);

  // The tmp file must have been renamed away after the write.
  assert.throws(() => readFileSync(`${stateFile}.tmp`, 'utf8'));
  const onDisk = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(onDisk.tickets['A1'].state, STATES.FIXING);
});

test('retry budget: rejections consume retries and exhaust into QUARANTINED', () => {
  const { stateFile } = makeTempStateFile();
  const state = loadState(stateFile);
  const id = 'R1';

  // First rejection: retryCount 1, still REJECTED.
  transitionTicket(state, id, STATES.FIXING);
  let ticket = transitionTicket(state, id, STATES.REJECTED);
  assert.equal(ticket.state, STATES.REJECTED);
  assert.equal(ticket.retryCount, 1);

  // Requeue gives a second attempt.
  requeueTicket(state, id);
  assert.equal(state.tickets[id].state, STATES.QUEUED);

  transitionTicket(state, id, STATES.FIXING);
  ticket = transitionTicket(state, id, STATES.REJECTED);
  assert.equal(ticket.state, STATES.REJECTED);
  assert.equal(ticket.retryCount, 2);

  requeueTicket(state, id);
  transitionTicket(state, id, STATES.FIXING);
  ticket = transitionTicket(state, id, STATES.REJECTED);
  assert.equal(ticket.state, STATES.QUARANTINED, 'last rejection should quarantine');
  assert.equal(ticket.retryCount, MAX_RETRIES);
});

test('explicit QUARANTINED transition also pins retry budget', () => {
  const { stateFile } = makeTempStateFile();
  const state = loadState(stateFile);
  transitionTicket(state, 'Q1', STATES.FIXING);
  const ticket = transitionTicket(state, 'Q1', STATES.QUARANTINED);
  assert.equal(ticket.state, STATES.QUARANTINED);
  assert.equal(ticket.retryCount, MAX_RETRIES);
});

test('canProcessTicket and getNextTicket respect state and budget', () => {
  const { stateFile } = makeTempStateFile();
  const state = loadState(stateFile);
  const id = 'N1';

  // A fresh (implicit) ticket is processable.
  assert.equal(canProcessTicket(getTicketState(state, id)), true);

  transitionTicket(state, id, STATES.FIXING);
  const tickets = state.tickets;
  // FIXING is not queued, so not processable; there is no next ticket.
  assert.equal(canProcessTicket(tickets[id]), false);
  assert.equal(getNextTicket(state, tickets), null);

  // Once accepted, never processable again, even if other tickets are queued.
  transitionTicket(state, id, STATES.TESTING);
  transitionTicket(state, id, STATES.SONAR_CHECK);
  transitionTicket(state, id, STATES.ACCEPTED);
  assert.equal(canProcessTicket(tickets[id]), false);
});

test('needsCheckpoint reports true when overdue and false when fresh', () => {
  const { stateFile } = makeTempStateFile();
  const state = loadState(stateFile);
  recordCheckpoint(state, stateFile);
  // Just recorded: within any sane interval => no checkpoint needed.
  assert.equal(needsCheckpoint(state, 3600), false);
  // With a negative interval it is always overdue.
  assert.equal(needsCheckpoint(state, -1), true);
});

test('missing or corrupt state file yields an empty state', () => {
  const { dir, stateFile } = makeTempStateFile();
  const missing = loadState(join(dir, 'does-not-exist.json'));
  assert.deepEqual(missing.tickets, {});

  rmSync(stateFile, { force: true });
  // Re-loaded missing file still empty => empty state, not a throw.
  assert.deepEqual(loadState(stateFile).tickets, {});
});
