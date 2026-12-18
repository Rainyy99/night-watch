/**
 * Omega Bridge: Calls Omega headlessly for triage ranking rationale.
 * Uses `omega chat --backend gateway --model <model> --json <prompt>`.
 * Falls back to deterministic ranking if Omega fails.
 *
 * The model NAME is passed to --model; OMEGA_MODEL_BASE_URL is provided as an
 * environment variable. The prompt is passed as an argv array (execFileSync),
 * never interpolated into a shell string, so quotes/metacharacters in ticket
 * text cannot break or inject into the command.
 */

import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const DEFAULT_MODEL = process.env.OMEGA_MODEL || 'deepseek-v4-flash-0731:free';
const DEFAULT_BASE_URL = process.env.OMEGA_MODEL_BASE_URL || 'https://your-omega-instance';

// Absolute path to the Omega CLI. Resolved once from config/env so the command
// is never looked up via PATH (SonarQube S4036). Can be overridden with the
// OMEGA_BIN environment variable.
const OMEGA_BIN = process.env.OMEGA_BIN || join(homedir(), 'workspace', 'tools', 'omega', 'bin', 'omega');

// CrowLLM free tier 429s often; retry the invocation up to 3 attempts total with
// a 30s pause between attempts before falling back to deterministic ranking.
const OMEGA_MAX_ATTEMPTS = 3;
const OMEGA_RETRY_DELAY_MS = 30 * 1000;

/**
 * Build an explicit env for every subprocess with a fixed, controlled PATH so
 * the PATH cannot be influenced by an untrusted environment (SonarQube S4036).
 * @param {object} [extra] additional env vars merged on top
 */
export function buildSpawnEnv(extra = {}) {
  return {
    ...process.env,
    PATH: '/usr/local/bin:/usr/bin:/bin',
    ...extra
  };
}

/**
 * Build the argv array for the Omega CLI invocation (execFileSync style, no
 * shell interpolation) so the model NAME goes to --model and the prompt is a
 * single argv element. Exported as a pure builder for contract testing.
 * @param {string} model model name
 * @param {string} prompt triage prompt
 * @returns {string[]}
 */
export function buildOmegaArgs(model, prompt) {
  return ['chat', '--backend', 'gateway', '--model', model, '--json', prompt];
}

/**
 * Check if Omega is available by verifying the absolute binary exists.
 * No PATH lookup is performed (SonarQube S4036).
 */
function omegaAvailable() {
  return existsSync(OMEGA_BIN);
}

/**
 * Build Omega triage prompt
 */
function buildTriagePrompt(tickets, topN = 10) {
  const issues = tickets.slice(0, topN).map((t, i) => {
    return `${i + 1}. [${t.severity}] ${t.key}: ${t.message?.substring(0, 100) || t.messageSummary?.substring(0, 100) || 'N/A'}`;
  }).join('\n');

  return `You are an expert code quality analyst. Rank the following SonarQube issues by priority for fixing.

${issues}

Rank the top ${topN} issues and explain in ONE LINE each why it should be fixed first. Return JSON array of objects with "id" (index from list) and "reason" (one line). Do not use any tools. Reply with only the JSON array.`;
}

/**
 * Synchronous sleep using Atomics.wait on a SharedArrayBuffer (no async, no
 * timers that could be skipped). Used to pause between Omega retry attempts.
 * @param {number} ms milliseconds to block
 */
function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const int32 = new Int32Array(sab);
  Atomics.wait(int32, 0, 0, ms);
}

/**
 * Parse the raw Omega chat output into a ranked JSON array.
 *
 * `omega chat --json` returns an ENVELOPE object {content: string, ...}, not a
 * bare JSON array, so a plain JSON.parse + Array.isArray never succeeds. The
 * real ranking JSON lives inside the envelope's `content` string (possibly
 * wrapped in ```json ... ``` fences).
 *
 * @param {string} output raw text from Omega
 * @returns {Array|null} parsed ranking array, or null on any garbage
 */
export function parseOmegaRanking(output) {
  if (typeof output !== 'string' || output.trim() === '') return null;

  const findArray = (text) => {
    const first = text.indexOf('[');
    const last = text.lastIndexOf(']');
    if (first === -1 || last === -1 || last < first) return null;
    const candidate = text.slice(first, last + 1);
    try {
      const parsed = JSON.parse(candidate);
      return Array.isArray(parsed) ? parsed : null;
    } catch (e) {
      return null;
    }
  };

  try {
    const parsed = JSON.parse(output);
    // Bare JSON array.
    if (Array.isArray(parsed)) return parsed;

    // Envelope object: try parsed.content directly, or extract the array from it.
    if (parsed && typeof parsed === 'object' && typeof parsed.content === 'string') {
      const direct = findArray(parsed.content);
      if (direct) return direct;
    }

    // If the whole output (not just content) fenced a JSON array, try that too.
    return findArray(output);
  } catch (e) {
    // Not valid JSON at all: extract the first-to-last bracket substring.
    return findArray(output);
  }
}

/**
 * Get Omega ranking using JSON mode.
 * @param {Array} tickets issues to rank
 * @param {number} topN how many to include in the prompt
 * @param {string} model model name passed to --model
 * @param {string} baseUrl value for OMEGA_MODEL_BASE_URL env
 * @returns {Promise<Array|null>} parsed JSON ranking, or null on any failure
 */
async function getOmegaRanking(tickets, topN = 10, model = DEFAULT_MODEL, baseUrl = DEFAULT_BASE_URL) {
  if (!omegaAvailable()) {
    console.log('[Omega Bridge] Omega not available, using deterministic ranking');
    return null;
  }

  const prompt = buildTriagePrompt(tickets, topN);

  let lastError = null;
  for (let attempt = 1; attempt <= OMEGA_MAX_ATTEMPTS; attempt++) {
    try {
      console.log(`[Omega Bridge] Invoking Omega for triage ranking (model ${model}) attempt ${attempt}/${OMEGA_MAX_ATTEMPTS}`);
      const output = execFileSync(OMEGA_BIN, buildOmegaArgs(model, prompt), {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 180 * 1000,
        maxBuffer: 16 * 1024 * 1024,
        env: buildSpawnEnv({ OMEGA_MODEL_BASE_URL: baseUrl })
      });

      const ranking = parseOmegaRanking(output);
      if (ranking) {
        console.log(`[Omega Bridge] Received ${ranking.length} ranked tickets from Omega`);
        return ranking;
      }

      // Bad/empty JSON is not rate-limit specific; retry anyway to be robust.
      lastError = new Error('Omega did not return a valid ranking JSON array');
    } catch (error) {
      lastError = error;
      console.error(`[Omega Bridge] Omega attempt ${attempt}/${OMEGA_MAX_ATTEMPTS} failed: ${error.message}`);
      if (/429|rate/i.test(error.message)) {
        console.log('[Omega Bridge] Rate limited (429); retrying after a pause');
      }
    }

    // Pause before the next attempt (sync sleep via Atomics.wait).
    if (attempt < OMEGA_MAX_ATTEMPTS) {
      console.log(`[Omega Bridge] Pausing ${OMEGA_RETRY_DELAY_MS / 1000}s before retry`);
      sleepSync(OMEGA_RETRY_DELAY_MS);
    }
  }

  console.error(`[Omega Bridge] All ${OMEGA_MAX_ATTEMPTS} attempts failed: ${lastError?.message}, using deterministic ranking`);
  return null;
}

/**
 * Apply Omega ranking to tickets
 */
function applyOmegaRanking(tickets, omegaRanks) {
  if (!omegaRanks) {
    return tickets; // Use default order
  }

  const rankedTickets = [];
  const remainingTickets = [];

  const rankMap = new Map();
  omegaRanks.forEach((r, i) => {
    const idx = Number.parseInt(r.id);
    if (!Number.isNaN(idx) && idx >= 0 && idx < tickets.length) {
      rankMap.set(idx, { ...r, originalIndex: idx });
    }
  });

  const sortedRanks = [...rankMap.entries()].sort((a, b) => a[1].originalIndex - b[1].originalIndex);

  sortedRanks.forEach(([_, rank]) => {
    rankedTickets.push(tickets[rank.originalIndex]);
  });

  for (let i = 0; i < tickets.length; i++) {
    if (!rankMap.has(i)) {
      rankedTickets.push(tickets[i]);
    }
  }

  return rankedTickets;
}

/**
 * Omega Bridge: Get ranked tickets with Omega triage.
 * @param {Array} tickets issues to rank
 * @param {object} [options] { topN, forceDeterministic, model, baseUrl, onStatus }
 */
export async function omegaBridge(tickets, options = {}) {
  const {
    topN = 10,
    forceDeterministic = false,
    model = DEFAULT_MODEL,
    baseUrl = DEFAULT_BASE_URL,
    onStatus
  } = options;

  if (forceDeterministic || !omegaAvailable()) {
    console.log('[Omega Bridge] Using deterministic ranking');
    if (typeof onStatus === 'function') onStatus('deterministic');
    return tickets;
  }

  const omegaRanks = await getOmegaRanking(tickets, topN, model, baseUrl);
  if (omegaRanks) {
    if (typeof onStatus === 'function') onStatus('omega');
    return applyOmegaRanking(tickets, omegaRanks);
  }

  if (typeof onStatus === 'function') onStatus('deterministic');
  return tickets;
}

/**
 * Get Omega bridge configuration
 */
export function getConfig() {
  return {
    omegaAvailable: omegaAvailable(),
    model: DEFAULT_MODEL,
    modelBaseUrl: DEFAULT_BASE_URL
  };
}

export { omegaAvailable, buildTriagePrompt, DEFAULT_MODEL, DEFAULT_BASE_URL };
