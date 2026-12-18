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
import { applyFix, finalizeFix } from './surgeon.mjs';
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
  omegaModel: 'deepseek-v4-flash-0731:free',
  omegaModelBaseUrl: 'https://your-omega-instance',
  timeoutMinutes: 360,
  checkpointInterval: 60
};

/**
 * Load configuration, merging nested caps over defaults so partial caps work.
 */
function loadConfig() {
  let data = {};
  if (existsSync(CONFIG_FILE)) {
    try {
      data = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
    } catch (e) {
      console.error(`[Crew] Failed to parse ${CONFIG_FILE}: ${e.message}`);
    }
  }

  // Merge nested caps field-by-field so a partial caps { diffSizeCap } keeps the
  // default protectedPaths and vice versa.
  const config = {
    ...DEFAULT_CONFIG,
    ...data,
    caps: {
      ...DEFAULT_CONFIG.caps,
      ...(data.caps || {})
    }
  };
  return config;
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
 * Build the prompt handed to Tirion for a single Sonar issue so it carries the
 * full context: rule, file path (with the "<project>:" prefix stripped), line,
 * severity, type and message, plus explicit constraints.
 * @param {object} ticket the Sonar issue
 * @returns {string} surgeon prompt
 */
export function buildSurgeonPrompt(ticket) {
  const component = ticket.component || '';
  // Strip the "<project>:" prefix SonarQube prepends to the file path.
  const colonIdx = component.indexOf(':');
  const filePath = colonIdx !== -1 ? component.slice(colonIdx + 1) : component;

  const line = ticket.line ?? ticket.textRange?.startLine ?? 'unknown';
  const msg = ticket.message || ticket.messageSummary || 'N/A';

  return [
    'Fix the following SonarQube issue:',
    '',
    `Rule: ${ticket.rule || 'unknown'}`,
    `File: ${filePath || 'unknown'}`,
    `Line: ${line}`,
    `Severity: ${ticket.severity || 'INFO'}`,
    `Type: ${ticket.type || 'unknown'}`,
    `Message: ${msg}`,
    '',
    'Make the smallest fix that resolves this issue.',
    'Edit only that file unless strictly necessary.',
    'Do not commit, do not merge, and do not change unrelated code or formatting.'
  ].join('\n');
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

  // Apply fix using Surgeon (flat options; surgeon resolves baseRepoPath etc.)
  const prompt = buildSurgeonPrompt(ticket);
  const fixResult = await applyFix(ticketId, prompt, {
    baseRepoPath: config.targetRepoPath,
    diffSizeCap: config.caps?.diffSizeCap,
    protectedPaths: config.caps?.protectedPaths,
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
    // Clean up the worktree left behind by a failed fix (best effort).
    if (!dryRun && fixResult.worktreeDir) {
      try {
        const fin = finalizeFix({
          baseRepoPath: config.targetRepoPath,
          worktreeDir: fixResult.worktreeDir,
          branchName: fixResult.branchName,
          accepted: false,
          ticketId
        });
        writeRunLog({ ticketId, event: 'FINALIZE', committed: fin.committed, branchName: fin.branchName });
      } catch (e) {
        console.error(`[Crew] Finalize cleanup failed: ${e.message}`);
      }
    }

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

  // Run Gatekeeper in the fix worktree, not in the crew's cwd.
  const gateResult = await gatekeeper(ticketId, config.testCommand, config.sonarProjectKey, {
    dryRun,
    cwd: fixResult.worktreeDir
  });

  writeRunLog({
    ticketId,
    event: 'TEST_AND_SONAR',
    gateVerdict: gateResult.verdict,
    sonarStatus: gateResult.sonarStatus,
    testPassed: gateResult.testResult?.success
  });

  // Finalize: commit accepted fixes, tear down the worktree either way.
  if (!dryRun) {
    try {
      const fin = finalizeFix({
        baseRepoPath: config.targetRepoPath,
        worktreeDir: fixResult.worktreeDir,
        branchName: fixResult.branchName,
        accepted: gateResult.verdict === 'ACCEPTED',
        ticketId
      });
      writeRunLog({ ticketId, event: 'FINALIZE', committed: fin.committed, branchName: fin.branchName });
    } catch (e) {
      console.error(`[Crew] Finalize failed: ${e.message}`);
    }
  }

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

  // Persist evidence (branch, diff stat, gate verdict) for the morning report.
  if (fixResult.branchName) {
    state = loadState();
    const ticketState = state.tickets[ticketId] || {};
    state.tickets[ticketId] = {
      ...ticketState,
      branchName: fixResult.branchName,
      diffStat: fixResult.diffStat,
      gateVerdict: gateResult.verdict,
      updatedAt: new Date().toISOString()
    };
    saveState(state);
  }
}

/**
 * Crew: Main orchestrator
 */
export async function crew(fixture = null, options = {}) {
  const { dryRun = false, timeoutMinutes = 360, maxTickets = 0 } = options;
  const startTime = Date.now();
  const config = loadConfig();

  console.log('🌙 Night Watch Crew Starting...');
  console.log(`Target: ${config.sonarProjectKey}`);
  console.log(`Test command: ${config.testCommand}`);
  console.log(`Timeout: ${timeoutMinutes} minutes`);
  console.log(`Dry run: ${dryRun}`);
  if (maxTickets > 0) console.log(`Max tickets: ${maxTickets}`);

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
    let omegaSource = null;
    const rankedIssues = await omegaBridge(issues, {
      topN: 10,
      forceDeterministic: dryRun,
      model: config.omegaModel,
      baseUrl: config.omegaModelBaseUrl,
      onStatus: s => { omegaSource = s; }
    });

    console.log(`Ranked ${rankedIssues.length} issues`);
    writeRunLog({
      event: 'OMEGA_RANKING_COMPLETE',
      rankedCount: rankedIssues.length,
      omegaSource,
      model: config.omegaModel,
      baseUrl: config.omegaModelBaseUrl
    });

    // Process each ticket
    console.log('\n--- SURGEON & GATEKEEPER PHASE ---');
    let processedCount = 0;

    // Resume safely: any ticket a previous (possibly killed) run left mid-flight
    // is reset to QUEUED so reprocessing never hits an invalid transition.
    let state = loadState();
    // Record whether this run actually resumes prior work BEFORE any processing:
    // the loaded state already contained tickets, or mid-flight tickets were
    // reset. Used to gate the pull-the-plug banner in the report.
    const ticketsAtCrewStart = Object.keys(state.tickets).length;
    const midFlightReset = resetMidFlightTickets(state);
    const resumedPriorWork = ticketsAtCrewStart > 0 || midFlightReset.length > 0;
    saveState(state);

    for (const ticket of rankedIssues) {
      const ticketId = ticket.key || ticket.id;

      // Stop starting new tickets once maxTickets (when set) is reached.
      if (maxTickets > 0 && processedCount >= maxTickets) {
        console.log(`[Crew] Max tickets reached: ${maxTickets}`);
        break;
      }

      // Check the timeout before starting each next ticket, not only after one finishes.
      const elapsedBefore = (Date.now() - startTime) / 60000;
      if (elapsedBefore >= timeoutMinutes) {
        console.log(`[Crew] Timeout reached after ${elapsedBefore.toFixed(1)} minutes`);
        writeRunLog({ event: 'TIMEOUT', elapsedMinutes: elapsedBefore });
        break;
      }

      // Reload the freshest persisted state: a previous iteration (or another
      // process) may have written terminal states for earlier tickets, and a
      // stale in-memory object would overwrite ACCEPTED/REJECTED back to QUEUED.
      state = loadState();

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

      // A ticket left REJECTED by a previous run would crash processTicket on
      // REJECTED -> FIXING; requeue it (REJECTED -> QUEUED, retryCount preserved)
      // before processing so it can be retried.
      if (ticketState?.state === STATES.REJECTED) {
        console.log(`[Crew] Requeueing previously rejected ticket: ${ticketId}`);
        transitionTicket(state, ticketId, STATES.QUEUED);
        saveState(state);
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
      pullThePlug: resumedPriorWork ? finalState.lastCheckpoint : null,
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
 * CLI entry point:
 *   node src/crew.mjs [--fixture <path>] [--dry-run]
 *                    [--max-tickets N]
 *                    [--timeout N | --timeout-minutes N]
 */
function main() {
  const args = process.argv.slice(2);
  let fixture = null;
  let dryRun = false;
  let timeoutMinutes = DEFAULT_CONFIG.timeoutMinutes;
  let maxTickets = 0;

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--fixture':
        fixture = args[++i];
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--max-tickets':
        maxTickets = Number.parseInt(args[++i], 10);
        if (Number.isNaN(maxTickets)) maxTickets = 0;
        break;
      case '--timeout':
      case '--timeout-minutes':
        timeoutMinutes = Number.parseInt(args[++i], 10);
        if (Number.isNaN(timeoutMinutes)) timeoutMinutes = DEFAULT_CONFIG.timeoutMinutes;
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
  crew(fixture, { dryRun, timeoutMinutes, maxTickets })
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
