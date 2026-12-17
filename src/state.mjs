/**
 * Ticket state machine with checkpointing.
 * States: QUEUED -> FIXING -> TESTING -> SONAR_CHECK -> ACCEPTED | REJECTED | QUARANTINED
 *
 * Retry budget: every REJECTED transition consumes one retry. A rejected ticket can be
 * requeued (REJECTED -> QUEUED via requeueTicket) to be tried again; once a ticket
 * exhausts its retry budget it is QUARANTINED and never processed again.
 *
 * State is checkpointed to a JSON file with an atomic tmp+rename write so a
 * "pull-the-plug" kill never corrupts it. loadState/saveState accept an explicit
 * stateFile so tests can use isolated per-test temp files.
 */

import * as fs from 'fs';

const DEFAULT_STATE_FILE = 'night-watch.state.json';
const MAX_RETRIES = 3;

// State definitions
const STATES = {
  QUEUED: 'QUEUED',
  FIXING: 'FIXING',
  TESTING: 'TESTING',
  SONAR_CHECK: 'SONAR_CHECK',
  ACCEPTED: 'ACCEPTED',
  REJECTED: 'REJECTED',
  QUARANTINED: 'QUARANTINED'
};

const TRANSITIONS = {
  [STATES.QUEUED]: [STATES.FIXING],
  [STATES.FIXING]: [STATES.TESTING, STATES.REJECTED, STATES.QUARANTINED],
  [STATES.TESTING]: [STATES.SONAR_CHECK, STATES.REJECTED],
  [STATES.SONAR_CHECK]: [STATES.ACCEPTED, STATES.REJECTED, STATES.QUARANTINED],
  [STATES.REJECTED]: [STATES.QUEUED], // requeue for a retry
  [STATES.ACCEPTED]: [],
  [STATES.QUARANTINED]: []
};

function nowIso() {
  return new Date().toISOString();
}

function emptyState() {
  return { tickets: {}, lastCheckpoint: null };
}

/**
 * Load state from disk or return empty if missing/corrupt.
 * @param {string} [stateFile] optional path (defaults to DEFAULT_STATE_FILE)
 */
function loadState(stateFile = DEFAULT_STATE_FILE) {
  try {
    const data = fs.readFileSync(stateFile, 'utf8');
    const parsed = JSON.parse(data);
    if (!parsed || typeof parsed !== 'object' || !parsed.tickets) {
      return emptyState();
    }
    return parsed;
  } catch {
    return emptyState();
  }
}

/**
 * Save state atomically using tmp+rename so a crash mid-write cannot corrupt it.
 * @param {string} [stateFile] optional path (defaults to DEFAULT_STATE_FILE)
 */
function saveState(state, stateFile = DEFAULT_STATE_FILE) {
  const tmpFile = `${stateFile}.tmp`;
  const json = JSON.stringify(state, null, 2);
  fs.writeFileSync(tmpFile, json, 'utf8');
  fs.renameSync(tmpFile, stateFile);
}

/**
 * Get ticket state or a fresh default (not persisted until written to state.tickets).
 */
function getTicketState(state, ticketId) {
  return state.tickets[ticketId] || {
    state: STATES.QUEUED,
    retryCount: 0,
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
}

/**
 * Transition a ticket to a new state.
 * Throws on an invalid transition. REJECTED consumes a retry; when the retry
 * budget is exhausted the ticket is QUARANTINED instead.
 */
function transitionTicket(state, ticketId, newState) {
  const ticket = state.tickets[ticketId] || getTicketState(state, ticketId);

  if (ticket.state === STATES.QUARANTINED) {
    throw new Error(`Cannot transition from QUARANTINED: ${ticket.state} -> ${newState}`);
  }

  if (!TRANSITIONS[ticket.state]?.includes(newState)) {
    throw new Error(`Invalid transition: ${ticket.state} -> ${newState}`);
  }

  if (newState === STATES.QUARANTINED) {
    ticket.retryCount = MAX_RETRIES;
  } else if (newState === STATES.REJECTED) {
    // Every rejection spends one retry; exhausted budget => quarantine.
    ticket.retryCount += 1;
    if (ticket.retryCount >= MAX_RETRIES) {
      newState = STATES.QUARANTINED;
    }
  }

  ticket.state = newState;
  ticket.updatedAt = nowIso();
  state.tickets[ticketId] = ticket;
  state.lastCheckpoint = nowIso();
  return ticket;
}

/**
 * Requeue a REJECTED ticket back to QUEUED for another attempt.
 * Returns the ticket after requeue.
 */
function requeueTicket(state, ticketId) {
  const ticket = state.tickets[ticketId];
  if (!ticket) {
    throw new Error(`Unknown ticket: ${ticketId}`);
  }
  if (ticket.state !== STATES.REJECTED) {
    throw new Error(`Cannot requeue ticket in state: ${ticket.state}`);
  }
  ticket.state = STATES.QUEUED;
  ticket.updatedAt = nowIso();
  state.lastCheckpoint = nowIso();
  return ticket;
}

/**
 * Check if a ticket can be processed (queued, retries left, not accepted).
 */
function canProcessTicket(ticket) {
  return ticket.state === STATES.QUEUED && ticket.retryCount < MAX_RETRIES;
}

/**
 * Get the next processable ticket id, or null.
 */
function getNextTicket(state, tickets) {
  for (const [id, ticket] of Object.entries(tickets)) {
    if (canProcessTicket(ticket)) {
      return id;
    }
  }
  return null;
}

/**
 * Record a checkpoint timestamp and persist.
 */
function recordCheckpoint(state, stateFile = DEFAULT_STATE_FILE) {
  state.lastCheckpoint = nowIso();
  saveState(state, stateFile);
  return state.lastCheckpoint;
}

/**
 * Check if a checkpoint is overdue given an interval (seconds).
 */
function needsCheckpoint(state, checkpointIntervalSeconds = 3600) {
  if (!state.lastCheckpoint) return true;
  const last = new Date(state.lastCheckpoint).getTime();
  const now = Date.now();
  return (now - last) / 1000 > checkpointIntervalSeconds;
}

export {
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
};
