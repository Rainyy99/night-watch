/**
 * Crew: Orchestrator for the Night Watch agent crew.
 * Scout -> for each ticket surgeon -> gatekeeper -> reporter.
 * Appends events to run-log.jsonl.
 * Handles pull-the-plug resume and dependency/flaky-test reruns.
 *
 * CLI: node src/crew.mjs [--fixture <path>] [--dry-run]
 */

import { loadState, transitionTicket, recordCheckpoint, STATES, saveState } from './state.mjs';
import { scout, getIssueSummary } from './scout.mjs';
import { applyFix } from './surgeon.mjs';
import { gatekeeper } from './gatekeeper.mjs';
import { report } from './reporter.mjs';
import { omegaBridge } from './omega-bridge.mjs';
import { readFileSync, existsSync, mkdirSync, appendFileSync } from 'fs';
import { join, dirname } from 'path';

const STATE_FILE = 'night-watch.state.json';
const RUN_LOG_FILE = 'run-log.jsonl';
const CONFIG_FILE = 'night-watch.config.json';

// Default config
const DEFAULT_CONFIG = {
  targetRepoPath: process.cwd(),
  sonarProjectKey: 'night-watch-demo',
  testCommand: 'node --test',
  caps: {
    diffSizeCap: 1024,
    protectedPaths: ['README.md', 'LICENSE', '.github', 'docs']
  },
  omegaModelBaseUrl: 'https://your-omega-instance',
  timeoutMinutes: 360,
  checkpointInterval: 60
};

/**
 * Load configuration
 */
function loadConfig() {
  if (existsSync(CONFIG_FILE)) {
    try {
      const data = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
      return { ...DEFAULT_CONFIG, ...data };
    } catch (e) {
      console.error(`[Crew] Failed to parse ${CONFIG_FILE}: ${e.message}`);
    }
  }
  return DEFAULT_CONFIG;
}

/**
 * Reset any ticket left mid-flight (FIXING/TESTING/SONAR_CHECK) back to QUEUED.
 *
 * A killed run may have checkpointer the ticket in a working state but never
 * reached a terminal one; reprocessing it must not crash on an invalid
 * transition (e.g. TESTING -> FIXING). Reset it to QUEUED so it is safely
 * retried, preserving its retry count and metadata.
 *
 * @param {object} state loaded state
 * @returns {string[]} ids that were reset
 */
function resetMidFlightTickets(state) {
  const midFlight = new Set([STATES.FIXING, STATES.TESTING, STATES.SONAR_CHECK]);
  const reset = [];
  for (const [id, ticket] of Object.entries(state.tickets)) {
    if (midFlight.has(ticket.state)) {
      ticket.state = STATES.QUEUED;
      ticket.updatedAt = new Date().toISOString();
      reset.push(id);
    }
  }
  if (reset.length) {
    console.log(`[Crew] Reset mid-flight tickets to QUEUED: ${reset.join(', ')}`);
  }
  return reset;
}

/**
 * Write event to run log
 */
function writeRunLog(event) {
  const entry = JSON.stringify({
    timestamp: new Date().toISOString(),
    ...event
  }) + '\n';

  mkdirSync(dirname(RUN_LOG_FILE), { recursive: true });
  appendFileSync(RUN_LOG_FILE, entry, 'utf8');
}

/**
 * Process a single ticket through the pipeline.
 * @param {object} ticket the Sonar issue
 * @param {object} config resolved config
 * @param {boolean} dryRun pass through to surgeon/gatekeeper
 */
async function processTicket(ticket, config, dryRun = false) {
  const ticketId = ticket.key || ticket.id;
  console.log(`\n=== Processing ticket: ${ticketId} ===`);

  // Transition to FIXING
  writeRunLog({ ticketId, event: 'START_FIXING' });
  let state = loadState();
  transitionTicket(state, ticketId, STATES.FIXING);
  saveState(state);

  // Apply fix using Surgeon
  const prompt = `Fix this SonarQube issue: ${ticket.message || ticket.messageSummary || 'N/A'}`;
  const fixResult = await applyFix(ticketId, prompt, {
    ...config,
    dryRun
  });

  writeRunLog({
    ticketId,
    event: 'FIX_ATTEMPT',
    fixSuccess: fixResult.success,
    fixDryRun: fixResult.dryRun,
    diffStat: fixResult.diffStat
  });

  if (!fixResult.success) {
    // Transition to REJECTED or QUARANTINED. A rejection spends a retry; if the
    // retry budget is exhausted the state machine itself quarantines the ticket.
    if (fixResult.violations?.length > 0 || fixResult.message?.includes('exceeds cap')) {
      writeRunLog({ ticketId, event: 'QUARANTINED', reason: fixResult.message });
      state = loadState();
      transitionTicket(state, ticketId, STATES.QUARANTINED);
      saveState(state);
    } else {
      writeRunLog({ ticketId, event: 'REJECTED', reason: fixResult.error });
      state = loadState();
      transitionTicket(state, ticketId, STATES.REJECTED);
      saveState(state);
    }
    return;
  }

  // Transition to TESTING
  writeRunLog({ ticketId, event: 'START_TESTING' });
  state = loadState();
  transitionTicket(state, ticketId, STATES.TESTING);
  saveState(state);

  // Run Gatekeeper
  const gateResult = await gatekeeper(ticketId, config.testCommand, config.sonarProjectKey, {
    dryRun
  });

  writeRunLog({
    ticketId,
    event: 'TEST_AND_SONAR',
    gateVerdict: gateResult.verdict,
    sonarStatus: gateResult.sonarStatus,
    testPassed: gateResult.testResult?.success
  });

  // Transition to SONAR_CHECK (skip in dry-run, where we still want a report)
  if (!dryRun) {
    state = loadState();
    transitionTicket(state, ticketId, STATES.SONAR_CHECK);
    saveState(state);
  }

  if (gateResult.verdict === 'ACCEPTED') {
    writeRunLog({ ticketId, event: 'ACCEPTED' });
    state = loadState();
    if (!dryRun) {
      transitionTicket(state, ticketId, STATES.ACCEPTED);
      saveState(state);
    } else {
      // A dry run makes no real progress, so always put the ticket back to
      // QUEUED (not only when it is new). Otherwise the last processed ticket
      // would be left in TESTING and a second dry run would resume from a
      // mid-flight state.
      const existing = state.tickets[ticketId] || {};
      state.tickets[ticketId] = { ...existing, state: STATES.QUEUED, updatedAt: new Date().toISOString() };
      saveState(state);
    }
  } else {
    writeRunLog({ ticketId, event: 'REJECTED', reason: gateResult.reason });
    state = loadState();
    if (!dryRun) {
      transitionTicket(state, ticketId, STATES.REJECTED);
      saveState(state);
    }
  }
}

/**
 * Crew: Main orchestrator
 */
export async function crew(fixture = null, options = {}) {
  const { dryRun = false, timeoutMinutes = 360 } = options;
  const startTime = Date.now();
  const config = loadConfig();

  console.log('🌙 Night Watch Crew Starting...');
  console.log(`Target: ${config.sonarProjectKey}`);
  console.log(`Test command: ${config.testCommand}`);
  console.log(`Timeout: ${timeoutMinutes} minutes`);
  console.log(`Dry run: ${dryRun}`);

  writeRunLog({ event: 'CREW_START', config });

  try {
    // Scout: Fetch or load issues
    console.log('\n--- SCOUT PHASE ---');
    const issues = await scout(config.sonarProjectKey, {
      fixture,
      dryRun
    });

    const summary = getIssueSummary(issues);
    console.log(`Scout summary: ${summary.total} issues found`);

    writeRunLog({ event: 'SCOUT_COMPLETE', totalIssues: summary.total, topIssue: summary.topIssue });

    // Omega Bridge: Apply triage ranking
    console.log('\n--- OMEGA TRIAGE ---');
    const rankedIssues = await omegaBridge(issues, {
      topN: 10,
      forceDeterministic: dryRun
    });

    console.log(`Ranked ${rankedIssues.length} issues`);
    writeRunLog({ event: 'OMEGA_RANKING_COMPLETE', rankedCount: rankedIssues.length });

    // Process each ticket
    console.log('\n--- SURGEON & GATEKEEPER PHASE ---');
    let processedCount = 0;

    // Resume safely: any ticket a previous (possibly killed) run left mid-flight
    // is reset to QUEUED so reprocessing never hits an invalid transition.
    const state = loadState();
    resetMidFlightTickets(state);
    saveState(state);

    for (const ticket of rankedIssues) {
      const ticketId = ticket.key || ticket.id;

      // Check if already accepted or quarantined
      const ticketState = state.tickets[ticketId];
      if (ticketState?.state === STATES.ACCEPTED) {
        console.log(`[Crew] Skipping already accepted ticket: ${ticketId}`);
        continue;
      }
      if (ticketState?.state === STATES.QUARANTINED) {
        console.log(`[Crew] Skipping quarantined ticket: ${ticketId}`);
        continue;
      }

      // Persist ticket metadata so the report can render it even in dry-run.
      // Default to QUEUED if the ticket is brand new, but preserve any existing
      // state/retryCount so a resumed run does not reset an in-progress ticket.
      const ticketMeta = {
        key: ticket.key,
        id: ticket.id,
        severity: ticket.severity,
        type: ticket.type,
        message: ticket.message || ticket.messageSummary,
        component: ticket.component,
        rule: ticket.rule,
        url: ticket.url
      };
      state.tickets[ticketId] = {
        state: STATES.QUEUED,
        retryCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...(state.tickets[ticketId] || {}),
        ...ticketMeta
      };
      saveState(state);

      // Process ticket
      await processTicket(ticket, config, dryRun);
      processedCount++;

      // Check timeout
      const elapsed = (Date.now() - startTime) / 60000;
      if (elapsed >= timeoutMinutes) {
        console.log(`[Crew] Timeout reached after ${elapsed.toFixed(1)} minutes`);
        writeRunLog({ event: 'TIMEOUT', elapsedMinutes: elapsed });
        break;
      }
    }

    // Get final state
    const finalState = loadState();
    const acceptedCount = Object.values(finalState.tickets).filter(t => t.state === STATES.ACCEPTED).length;
    const rejectedCount = Object.values(finalState.tickets).filter(t => t.state === STATES.REJECTED).length;
    const quarantinedCount = Object.values(finalState.tickets).filter(t => t.state === STATES.QUARANTINED).length;

    // Generate report
    console.log('\n--- REPORTER PHASE ---');
    const reportData = {
      startTime,
      endTime: Date.now(),
      runDuration: `${((Date.now() - startTime) / 1000 / 60).toFixed(1)} minutes`,
      tickets: Object.values(finalState.tickets).map(t => ({
        ...t,
        state: t.state || STATES.QUEUED,
        severity: t.severity || 'INFO',
        message: t.message || t.messageSummary || 'N/A'
      })),
      pullThePlug: finalState.lastCheckpoint,
      summary: {
        processed: processedCount,
        accepted: acceptedCount,
        rejected: rejectedCount,
        quarantined: quarantinedCount
      }
    };

    const reportOutput = report(reportData);

    writeRunLog({
      event: 'CREW_COMPLETE',
      processedCount,
      acceptedCount,
      rejectedCount,
      quarantinedCount,
      reportFiles: reportOutput
    });

    console.log('\n✨ Night Watch Crew Complete!');
    console.log(`  Processed: ${processedCount}`);
    console.log(`  Accepted: ${acceptedCount}`);
    console.log(`  Rejected: ${rejectedCount}`);
    console.log(`  Quarantined: ${quarantinedCount}`);
    console.log(`\n  Report: ${reportOutput.markdownFile}`);
    console.log(`  Dashboard: ${reportOutput.htmlFile}`);

    return {
      processedCount,
      acceptedCount,
      rejectedCount,
      quarantinedCount,
      reportFiles: reportOutput
    };

  } catch (error) {
    console.error('[Crew] Fatal error:', error);
    writeRunLog({ event: 'CREW_ERROR', error: error.message, stack: error.stack });

    // Final checkpoint before exiting
    const finalState = loadState();
    recordCheckpoint(finalState);

    throw error;
  }
}

/**
 * Check if crew should resume from checkpoint
 */
function checkResume() {
  if (existsSync(STATE_FILE)) {
    const state = loadState();
    if (state.lastCheckpoint) {
      console.log('[Crew] Found checkpoint, will resume from:', state.lastCheckpoint);
      return true;
    }
  }
  return false;
}

/**
 * CLI entry point: node src/crew.mjs [--fixture <path>] [--dry-run]
 */
function main() {
  const args = process.argv.slice(2);
  let fixture = null;
  let dryRun = false;
  let timeoutMinutes = DEFAULT_CONFIG.timeoutMinutes;

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--fixture':
        fixture = args[++i];
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--timeout':
        timeoutMinutes = Number.parseInt(args[++i], 10) || DEFAULT_CONFIG.timeoutMinutes;
        break;
      default:
        console.error(`Unknown argument: ${args[i]}`);
        process.exitCode = 1;
        return;
    }
  }

  if (fixture && !existsSync(fixture)) {
    console.error(`Fixture not found: ${fixture}`);
    process.exitCode = 1;
    return;
  }

  checkResume();
  crew(fixture, { dryRun, timeoutMinutes })
    .catch(err => {
      console.error('[Crew] CLI error:', err);
      process.exitCode = 1;
    });
}

// Run when invoked directly as a CLI (node src/crew.mjs ...)
if (typeof process !== 'undefined' && process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main();
}

export { loadConfig, checkResume };
