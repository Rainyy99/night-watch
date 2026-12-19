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
import { gatekeeper, runTests } from './gatekeeper.mjs';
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
  checkpointInterval: 60,
  watchIntervalMinutes: 15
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
 * Watch phase: keep watching the queue until the shift timeout.
 *
 * Runs after the ticket-processing loop when NOT dry-running and elapsed time is
 * still below timeoutMinutes. Each cycle:
 *  - Sleeps for watchIntervalMs (capped so it never passes the deadline).
 *  - Re-scouts the Sonar project (same scout() call as the scout phase).
 *  - Counts open issues and processes only truly new ones: an issue is new only
 *    if its key is absent from knownIssueKeys AND not already in state.tickets.
 *    Known-but-unprocessed issues (e.g. the remaining queue when the main loop
 *    hit maxTickets) and REJECTED tickets are never reprocessed in watch. After
 *    processing a new issue its key is added to knownIssueKeys so it is not
 *    picked up again on the next cycle. Processing respects maxTickets if set.
 *  - Runs the configured testCommand once in config.targetRepoPath as a
 *    flaky-test rerun, recording testPassed (a failing test must not crash).
 *
 * Exported as a pure helper over injected dependencies so tests can exercise the
 * loop directly (fixture mode cannot reach it because dry-run skips watch).
 *
 * @param {object} deps injected dependencies:
 *   - scoutFn({ fixture }) -> ranked issues
 *   - processFn(ticket, config, dryRun) -> the existing processTicket() path
 *   - runTestsFn(testCommand, cwd) -> { success } test runner
 *   - sleepFn(ms) -> Promise<void>
 *   - nowFn() -> number (ms epoch)
 *   - logFn(entry) -> record a run-log event
 *   - loadStateFn() / saveStateFn(state) optional persistence overrides (default to
 *     the live night-watch.state.json; tests should inject no-op versions so a unit
 *     test cannot clobber the real file).
 * @param {object} opts
 *   - deadlineMs number: shift deadline (Date.now() at start + timeoutMinutes)
 *   - watchIntervalMs number: per-cycle delay
 *   - maxWatchCycles number: 0 = unlimited
 *   - state object: loaded state (with .tickets)
 *   - config object: resolved config (sonarProjectKey, testCommand, targetRepoPath)
 *   - dryRun boolean: must be false (caller guards)
 *   - maxTickets number: 0 = unlimited
 *   - shiftStartMs number (optional): crew start epoch; when given, elapsedMinutes in
 *     WATCH_CYCLE is measured from it (else measured from the watch phase start).
 *   - knownIssueKeys Set<string>: key||id of every issue the crew already knows
 *     from the initial scout. Issues in this set are never treated as new.
 * @returns {Promise<{ cycles: number }>}
 */
export async function watchPhase(deps, opts) {
  const {
    scoutFn = scout,
    processFn = processTicket,
    runTestsFn = runTests,
    sleepFn = sleep,
    nowFn = Date.now,
    logFn = writeRunLog,
    loadStateFn = loadState,
    saveStateFn = saveState
  } = deps;

  const {
    deadlineMs,
    watchIntervalMs = 15 * 60 * 1000,
    maxWatchCycles = 0,
    state,
    config,
    dryRun = false,
    maxTickets = 0,
    shiftStartMs = null,
    knownIssueKeys = new Set()
  } = opts;

  let cycles = 0;
  const startWatchTime = nowFn();

  for (;;) {
    // Stop at maxWatchCycles before sleeping, so we never run a partial cycle or
    // return a cycle count that exceeds the cap.
    if (maxWatchCycles > 0 && cycles >= maxWatchCycles) break;

    // If we'd hit the deadline this cycle anyway, stop before sleeping.
    if (nowFn() >= deadlineMs) break;

    // Sleep, but never past the deadline.
    const remaining = deadlineMs - nowFn();
    const sleepMs = Math.min(watchIntervalMs, Math.max(0, remaining));
    await sleepFn(sleepMs);
    if (sleepMs === 0) break; // nothing left; do not run a partial cycle

    cycles += 1;

    const elapsedMinutes = ((nowFn() - (shiftStartMs ?? startWatchTime)) / 60000).toFixed(1);

    // Re-scout the same project as the scout phase.
    let issues = [];
    try {
      issues = await scoutFn({ fixture: null });
    } catch (e) {
      issues = [];
    }

    // Count open issues and find truly new ones: an issue is new only if its key
    // is not already known from the initial scout AND it is not already in state.
    // Known-but-unprocessed issues (leftovers when the main loop hit maxTickets)
    // and REJECTED tickets are never reprocessed in watch.
    let openIssues = 0;
    const newIssues = [];
    for (const ticket of issues) {
      openIssues += 1;
      const ticketId = ticket.key || ticket.id;
      if (!knownIssueKeys.has(ticketId) && !state.tickets[ticketId]) {
        newIssues.push(ticket);
      }
    }

    // Run the configured testCommand once as a flaky-test rerun.
    let testPassed = false;
    try {
      const res = await runTestsFn(config.testCommand, config.targetRepoPath);
      testPassed = res?.success === true;
    } catch {
      testPassed = false;
    }

    logFn({ event: 'WATCH_CYCLE', cycle: cycles, elapsedMinutes, openIssues, newIssues: newIssues.length, testPassed });

    // Process new/rejected issues with the existing processTicket() path.
    let watchedProcessed = 0;
    for (const ticket of newIssues) {
      const ticketId = ticket.key || ticket.id;
      const existing = state.tickets[ticketId];
      // Skip already-accepted/quarantined and, when maxTickets is set, stop.
      if (existing?.state === STATES.ACCEPTED || existing?.state === STATES.QUARANTINED) continue;
      if (maxTickets > 0 && watchedProcessed >= maxTickets) break;

      await processFn(ticket, config, dryRun);
      watchedProcessed += 1;
      // A processed issue is known from here on, so a later cycle never re-picks it up.
      knownIssueKeys.add(ticketId);
      // Reload fresh state each iteration (mirrors the main loop).
      const fresh = loadStateFn();
      state.tickets = fresh.tickets;
      state.lastCheckpoint = fresh.lastCheckpoint;
    }
  }

  return { cycles };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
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

    // WATCH PHASE: keep watching the queue until the shift timeout. Only when NOT
    // dry-running and there is still time left (an empty queue is not the end of
    // an overnight shift).
    let watchCycles = 0;
    const elapsedAfterQueue = (Date.now() - startTime) / 60000;
    if (!dryRun && elapsedAfterQueue < timeoutMinutes) {
      const remainingMinutes = timeoutMinutes - elapsedAfterQueue;
      console.log(`\n--- WATCH PHASE --- (${remainingMinutes.toFixed(1)} minutes remaining)`);
      writeRunLog({ event: 'WATCH_START', remainingMinutes });

      // Parse the configured watchInterval plus optional test overrides.
      const watchIntervalMs = options.watchIntervalMs ??
        (config.watchIntervalMinutes ?? DEFAULT_CONFIG.watchIntervalMinutes) * 60 * 1000;
      const maxWatchCycles = options.maxWatchCycles ?? 0;

      const watchState = loadState();
      // Every issue seen by the initial scout is already known: the watch phase
      // must not re-treat the remaining queue (left behind when maxTickets capped
      // the main loop) as new, so only genuinely new issues get processed there.
      const knownIssueKeys = new Set(rankedIssues.map(t => t.key || t.id));
      const watchResult = await watchPhase(
        {
          scoutFn: (...args) => scout(config.sonarProjectKey, ...args),
          processFn: processTicket,
          runTestsFn: runTests,
          nowFn: Date.now,
          logFn: writeRunLog
        },
        {
          deadlineMs: startTime + timeoutMinutes * 60 * 1000,
          watchIntervalMs,
          maxWatchCycles,
          state: watchState,
          config,
          dryRun: false,
          maxTickets,
          shiftStartMs: startTime,
          knownIssueKeys
        }
      );
      watchCycles = watchResult.cycles;

      writeRunLog({ event: 'WATCH_END', cycles: watchCycles, elapsedMinutes: ((Date.now() - startTime) / 60000).toFixed(1) });
      console.log(`[Crew] Watch phase complete after ${watchCycles} cycles`);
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
      watchCycles,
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
