/**
 * Gatekeeper: Runs the target repo test command and checks the Sonar quality gate.
 * Verdict: ACCEPTED only if tests pass AND gate status is OK or WARN.
 * Never merges.
 *
 * For testability, the test runner and quality-gate checker can be injected via
 * options (runTestsFn / qualityGateFn); by default the real implementations run.
 */

import { execSync } from 'child_process';
import https from 'https';

const SONAR_API_BASE = 'https://sonarcloud.io/api';

/**
 * Build an explicit env for every subprocess with a fixed, controlled PATH so
 * the PATH cannot be influenced by an untrusted environment (SonarQube S4036).
 * @param {object} [extra] additional env vars merged on top
 */
function buildSpawnEnv(extra = {}) {
  return {
    ...process.env,
    PATH: '/usr/local/bin:/usr/bin:/bin',
    ...extra
  };
}

/**
 * Run the target repo test command synchronously.
 * @param {string} testCommand shell command to run
 * @param {string} [cwd] working directory for the test run (defaults to process.cwd())
 * @returns {{success: boolean, error?: string}}
 */
function runTests(testCommand, cwd) {
  console.log(`[Gatekeeper] Running tests: ${testCommand} (cwd ${cwd || process.cwd()})`);
  try {
    execSync(testCommand, {
      stdio: 'inherit',
      cwd: cwd || process.cwd(),
      timeout: 10 * 60 * 1000,
      maxBuffer: 32 * 1024 * 1024,
      env: buildSpawnEnv()
    });
    console.log('[Gatekeeper] Tests passed');
    return { success: true };
  } catch (error) {
    console.error(`[Gatekeeper] Tests failed: ${error.message}`);
    return { success: false, error: error.message };
  }
}

/**
 * Check Sonar quality gate status via the public API.
 * @param {string} projectKey
 * @returns {Promise<string>} e.g. 'OK' | 'WARN' | 'ERROR' | 'UNKNOWN'
 */
function checkSonarQualityGate(projectKey) {
  const url = `${SONAR_API_BASE}/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}`;

  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => (data += chunk));
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const status = json.projectStatus?.status || 'UNKNOWN';
          resolve(status);
        } catch (e) {
          reject(new Error(`Failed to parse Sonar quality gate response: ${e.message}`));
        }
      });
    }).on('error', reject);
  });
}

/**
 * Decide the verdict from test result + gate status.
 * ACCEPTED only when tests pass AND gate is OK or WARN; otherwise REJECTED.
 */
function decideVerdict(testResult, sonarStatus) {
  if (!testResult.success) {
    return { verdict: 'REJECTED', reason: 'Tests failed', testResult, sonarStatus };
  }

  if (!sonarStatus) {
    return { verdict: 'REJECTED', reason: 'No quality gate result available', testResult, sonarStatus };
  }

  const allowedStatuses = ['OK', 'WARN'];
  if (allowedStatuses.includes(sonarStatus)) {
    return { verdict: 'ACCEPTED', sonarStatus, testResult };
  }

  return {
    verdict: 'REJECTED',
    reason: `Sonar quality gate failed: ${sonarStatus}`,
    sonarStatus,
    testResult
  };
}

/**
 * Run tests + Sonar gate check and return a verdict.
 * @param {string} ticketId
 * @param {string} testCommand
 * @param {string} projectKey
 * @param {object} [options] { dryRun, runTestsFn, qualityGateFn, cwd }
 */
export async function gatekeeper(ticketId, testCommand, projectKey, options = {}) {
  const { dryRun = false, runTestsFn = runTests, qualityGateFn = checkSonarQualityGate, cwd } = options;

  console.log(`[Gatekeeper] Checking ${ticketId}`);

  if (dryRun) {
    console.log(`[Gatekeeper] Dry run: skipping test execution`);
    return {
      verdict: 'ACCEPTED',
      dryRun: true,
      message: 'Dry run mode - no tests run'
    };
  }

  const testResult = await runTestsFn(testCommand, cwd);
  console.log(`[Gatekeeper] Test result: ${testResult.success ? 'PASS' : 'FAIL'}`);

  const sonarStatus = await qualityGateFn(projectKey);
  console.log(`[Gatekeeper] Sonar quality gate: ${sonarStatus}`);

  const result = decideVerdict(testResult, sonarStatus);
  console.log(`[Gatekeeper] Verdict: ${result.verdict}`);
  return result;
}

/**
 * Validate gatekeeper-related config.
 * @deprecated kept for compatibility with crew.mjs imports
 */
export function validateConfig(config) {
  const errors = [];

  if (!config.testCommand) {
    errors.push('testCommand is required');
  }

  if (!config.projectKey) {
    errors.push('projectKey is required');
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

export { runTests, checkSonarQualityGate, decideVerdict };
