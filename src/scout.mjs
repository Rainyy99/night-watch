/**
 * Scout: Fetch and rank issues from SonarQube Cloud.
 * Supports both live API and local fixture mode.
 *
 * Live mode uses the SonarQube Cloud public issues endpoint:
 *   https://sonarcloud.io/api/issues/search?componentKeys=<project>&resolved=false&ps=100
 */

import https from 'https';
import { readFileSync } from 'fs';

const SONAR_API_BASE = 'https://sonarcloud.io/api';

/**
 * Fetch issues from SonarQube Cloud API.
 * @param {string} componentKey project key
 * @param {number} [ps=100] page size
 * @returns {Promise<Array>}
 */
function fetchIssues(componentKey, ps = 100) {
  const url = `${SONAR_API_BASE}/issues/search?componentKeys=${encodeURIComponent(componentKey)}&resolved=false&ps=${ps}`;

  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => (data += chunk));
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve(json.issues || []);
        } catch (e) {
          reject(new Error(`Failed to parse Sonar response: ${e.message}`));
        }
      });
    }).on('error', reject);
  });
}

/**
 * Rank issues by severity (BLOCKER > CRITICAL > MAJOR > MINOR > INFO)
 * then by type (BUG > VULNERABILITY > SECURITY_HOTSPOT > CODE_SMELL).
 * The sort is by a composite score; ties break on the original list order
 * (stable sort via index tiebreak).
 */
function rankIssues(issues) {
  const severityOrder = { BLOCKER: 5, CRITICAL: 4, MAJOR: 3, MINOR: 2, INFO: 1 };
  const typeOrder = { BUG: 4, VULNERABILITY: 3, SECURITY_HOTSPOT: 2, CODE_SMELL: 1 };

  return issues
    .map((issue, index) => ({
      ...issue,
      severityScore: severityOrder[issue.severity] || 0,
      typeScore: typeOrder[issue.type] || 0,
      score: (severityOrder[issue.severity] || 0) * 10 + (typeOrder[issue.type] || 0),
      _index: index
    }))
    .sort((a, b) => b.score - a.score || a._index - b._index)
    .map(({ _index, ...issue }) => issue); // strip internal tiebreak field
}

/**
 * Load fixture issues from a local file. The fixture may be either a bare
 * array of issues (preferred) or a Sonar-shaped { issues: [...] } envelope.
 */
function loadFixture(fixturePath) {
  try {
    const data = readFileSync(fixturePath, 'utf8');
    const parsed = JSON.parse(data);
    return Array.isArray(parsed) ? parsed : (parsed.issues || []);
  } catch (e) {
    throw new Error(`Failed to load fixture ${fixturePath}: ${e.message}`);
  }
}

/**
 * Scout: Fetch or load issues and return the ranked list.
 * @param {string} componentKey SonarQube Cloud project key
 * @param {object} [options] { fixture, dryRun }
 * @returns {Promise<Array>} ranked issues
 */
async function scout(componentKey, options = {}) {
  const { fixture, dryRun = false } = options;

  if (fixture) {
    console.log(`[Scout] Loading fixture ${fixture}`);
    const issues = loadFixture(fixture);
    console.log(`[Scout] Found ${issues.length} open issues (fixture)`);
    return rankIssues(issues);
  }

  if (dryRun) {
    console.log('[Scout] Dry run: no live fetch');
    return [];
  }

  console.log(`[Scout] Fetching issues from SonarQube Cloud for component ${componentKey}`);
  const issues = await fetchIssues(componentKey);
  console.log(`[Scout] Found ${issues.length} open issues (live)`);
  return rankIssues(issues);
}

/**
 * Get a summary of an issue list (severity counts + top issue).
 */
function getIssueSummary(issues) {
  const counts = { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, INFO: 0 };
  for (const i of issues) {
    if (counts[i.severity] !== undefined) counts[i.severity]++;
  }

  return {
    total: issues.length,
    counts,
    topIssue: issues[0] || null
  };
}

export { scout, rankIssues, loadFixture, getIssueSummary };
