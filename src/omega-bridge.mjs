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

const DEFAULT_MODEL = process.env.OMEGA_MODEL || 'deepseek-v4-flash-0731:free';
const DEFAULT_BASE_URL = process.env.OMEGA_MODEL_BASE_URL || 'https://your-omega-instance';

// Absolute path to the Omega CLI. Resolved once from config/env so the command
// is never looked up via PATH (SonarQube S4036). Can be overridden with the
// OMEGA_BIN environment variable.
const OMEGA_BIN = process.env.OMEGA_BIN || '/home/hatch/workspace/tools/omega/bin/omega';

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

Rank the top ${topN} issues and explain in ONE LINE each why it should be fixed first. Return JSON array of objects with "id" (index from list) and "reason" (one line).`;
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

  try {
    console.log(`[Omega Bridge] Invoking Omega for triage ranking (model ${model})`);
    const output = execFileSync(OMEGA_BIN, buildOmegaArgs(model, prompt), {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env: buildSpawnEnv({ OMEGA_MODEL_BASE_URL: baseUrl })
    });

    const json = JSON.parse(output);
    if (Array.isArray(json)) {
      console.log(`[Omega Bridge] Received ${json.length} ranked tickets from Omega`);
      return json;
    }

    console.log('[Omega Bridge] Omega did not return expected JSON array, using fallback');
    return null;
  } catch (error) {
    console.error(`[Omega Bridge] Omega failed: ${error.message}, using deterministic ranking`);
    return null;
  }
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
 * @param {object} [options] { topN, forceDeterministic, model, baseUrl }
 */
export async function omegaBridge(tickets, options = {}) {
  const {
    topN = 10,
    forceDeterministic = false,
    model = DEFAULT_MODEL,
    baseUrl = DEFAULT_BASE_URL
  } = options;

  if (forceDeterministic || !omegaAvailable()) {
    console.log('[Omega Bridge] Using deterministic ranking');
    return tickets;
  }

  const omegaRanks = await getOmegaRanking(tickets, topN, model, baseUrl);
  if (omegaRanks) {
    return applyOmegaRanking(tickets, omegaRanks);
  }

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
