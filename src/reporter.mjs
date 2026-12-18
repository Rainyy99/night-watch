/**
 * Reporter: Writes morning report as Markdown + HTML dashboard.
 * Dark theme, ticket table with states, evidence links.
 */

import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';

const DEFAULT_REPORT_DIR = 'reports';
const MARKDOWN_BASENAME = 'morning-report.md';
const HTML_BASENAME = 'dashboard.html';

/**
 * Format timestamp for display
 */
function formatTimestamp(isoString) {
  if (!isoString) return 'N/A';
  const date = new Date(isoString);
  return date.toISOString().replace('T', ' ').substring(0, 19);
}

/**
 * Derive the Fix Result display value for a ticket.
 *
 * crew persists branchName, diffStat and gateVerdict on the ticket in state,
 * but older entries only carry fixResult. Preference order:
 *  1. fixResult when present;
 *  2. branch name (plus ' (+A/-D)' diff stat when present), e.g. 'fix-KEY (+27/-23)';
 *  3. 'N/A'.
 * Pipe characters are escaped for the Markdown table cell.
 * @param {object} t ticket
 * @returns {string}
 */
function deriveFixResult(t) {
  if (t.fixResult) return String(t.fixResult).replace(/\|/g, '\\|');
  if (t.branchName) {
    let value = t.branchName;
    if (t.diffStat && (t.diffStat.additions !== undefined || t.diffStat.deletions !== undefined)) {
      const add = t.diffStat.additions || 0;
      const del = t.diffStat.deletions || 0;
      value += ` (+${add}/-${del})`;
    }
    return value.replace(/\|/g, '\\|');
  }
  return 'N/A';
}

/**
 * Get state badge HTML
 */
function getStateBadge(state) {
  const colors = {
    QUEUED: 'bg-gray-500',
    FIXING: 'bg-blue-500',
    TESTING: 'bg-yellow-500',
    SONAR_CHECK: 'bg-orange-500',
    ACCEPTED: 'bg-green-500',
    REJECTED: 'bg-red-500',
    QUARANTINED: 'bg-gray-700'
  };
  const color = colors[state] || 'bg-gray-500';
  return `<span class="px-2 py-1 rounded text-xs text-white ${color}">${state}</span>`;
}

/**
 * Get severity badge HTML
 */
function getSeverityBadge(severity) {
  const colors = {
    BLOCKER: 'bg-red-600',
    CRITICAL: 'bg-orange-500',
    MAJOR: 'bg-yellow-500',
    MINOR: 'bg-blue-400',
    INFO: 'bg-gray-400'
  };
  const color = colors[severity] || 'bg-gray-400';
  return `<span class="px-2 py-1 rounded text-xs text-white ${color}">${severity}</span>`;
}

/**
 * Write Markdown morning report
 */
function writeMarkdownReport(data) {
  const { startTime, endTime, tickets, runDuration, pullThePlug } = data;
  const MARKDOWN_FILE = join(data.reportDir || DEFAULT_REPORT_DIR, MARKDOWN_BASENAME);

  const header = `# Night Watch Morning Report\n\n`;
  const runInfo = `**Run Duration:** ${runDuration}\n`;
  const startTimeInfo = `**Started:** ${formatTimestamp(startTime)}\n`;
  const endTimeInfo = `**Ended:** ${formatTimestamp(endTime)}\n`;
  const pullThePlugInfo = pullThePlug ? `**⚠️ Pull-the-plug resume detected** - state checkpointed at ${formatTimestamp(pullThePlug)}\n` : '';
  const divider = `---\n\n`;

  let tableRows = tickets.map(t => {
    const statusBadge = getStateBadge(t.state);
    const severityBadge = getSeverityBadge(t.severity || 'INFO');
    const issueKey = t.key || t.id || 'N/A';
    const message = t.message || t.messageSummary || 'N/A';
    const url = t.url || '#';

    return `| ${statusBadge} | ${severityBadge} | ${issueKey} | ${message.substring(0, 50)}... | ${deriveFixResult(t)} |`;
  }).join('\n');

  const table = `| Status | Severity | Key | Message | Fix Result |\n`;
  const tableHeaders = `|--------|----------|-----|---------|------------|\n`;
  const tableBody = tableRows + '\n';

  const footer = `\n---\n\n`;
  const summary = `**Summary:** ${tickets.length} tickets processed (${tickets.filter(t => t.state === 'ACCEPTED').length} accepted, ${tickets.filter(t => t.state === 'REJECTED').length} rejected, ${tickets.filter(t => t.state === 'QUARANTINED').length} quarantined)\n`;

  const content = header + runInfo + startTimeInfo + endTimeInfo + pullThePlugInfo + divider + table + tableHeaders + tableBody + footer + summary;

  // Ensure reports directory exists
  mkdirSync(data.reportDir || DEFAULT_REPORT_DIR, { recursive: true });

  writeFileSync(MARKDOWN_FILE, content, 'utf8');
  console.log(`[Reporter] Written Markdown report: ${MARKDOWN_FILE}`);
}

/**
 * Write HTML dashboard
 */
function writeHtmlDashboard(data) {
  const { startTime, endTime, tickets, runDuration, pullThePlug } = data;
  const HTML_FILE = join(data.reportDir || DEFAULT_REPORT_DIR, HTML_BASENAME);

  const tableRows = tickets.map(t => {
    const statusClass = t.state === 'ACCEPTED' ? 'text-green-400' : t.state === 'REJECTED' ? 'text-red-400' : 'text-gray-300';
    const severityClass = t.severity === 'BLOCKER' ? 'text-red-500' : t.severity === 'CRITICAL' ? 'text-orange-500' : 'text-yellow-500';
    const issueKey = t.key || t.id || 'N/A';
    const message = t.message || t.messageSummary || 'N/A';
    const fixResult = deriveFixResult(t);

    return `<tr>
      <td class="px-4 py-2 border-b border-gray-700 ${statusClass}">${t.state}</td>
      <td class="px-4 py-2 border-b border-gray-700 ${severityClass}">${t.severity}</td>
      <td class="px-4 py-2 border-b border-gray-700">${issueKey}</td>
      <td class="px-4 py-2 border-b border-gray-700 max-w-xs truncate">${message}</td>
      <td class="px-4 py-2 border-b border-gray-700">${fixResult}</td>
    </tr>`;
  }).join('\n');

  const summaryStats = tickets.reduce((acc, t) => {
    acc[t.state] = (acc[t.state] || 0) + 1;
    return acc;
  }, {});

  const content = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Night Watch Dashboard</title>
  <style>
    body {
      font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
      background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
      color: #e0e0e0;
      margin: 0;
      padding: 20px;
    }
    .container {
      max-width: 1200px;
      margin: 0 auto;
    }
    h1 {
      text-align: center;
      color: #00d4ff;
      margin-bottom: 10px;
    }
    .info {
      text-align: center;
      color: #888;
      margin-bottom: 30px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      background: rgba(255, 255, 255, 0.05);
      border-radius: 8px;
      overflow: hidden;
    }
    th {
      background: rgba(0, 212, 255, 0.2);
      padding: 12px;
      text-align: left;
      font-weight: 600;
    }
    td {
      padding: 12px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    }
    tr:hover {
      background: rgba(255, 255, 255, 0.05);
    }
    .status-accepted { color: #00ff88; }
    .status-rejected { color: #ff4444; }
    .status-queued { color: #888; }
    .status-fixing { color: #00aaff; }
    .status-testing { color: #ffaa00; }
    .status-sonar-check { color: #ff8800; }
    .status-quarantined { color: #666; }
    .summary {
      margin-top: 30px;
      padding: 20px;
      background: rgba(0, 212, 255, 0.1);
      border-radius: 8px;
    }
    .summary h2 {
      margin-top: 0;
      color: #00d4ff;
    }
    .summary-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 15px;
      margin-top: 15px;
    }
    .summary-item {
      background: rgba(255, 255, 255, 0.05);
      padding: 15px;
      border-radius: 6px;
      text-align: center;
    }
    .summary-item .count {
      font-size: 2em;
      font-weight: bold;
    }
    .summary-item .label {
      color: #888;
      font-size: 0.9em;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>🌙 Night Watch Dashboard</h1>
    <div class="info">
      <p><strong>Run Duration:</strong> ${runDuration}</p>
      <p><strong>Started:</strong> ${new Date(startTime).toISOString().replace('T', ' ').substring(0, 19)}</p>
      <p><strong>Ended:</strong> ${new Date(endTime).toISOString().replace('T', ' ').substring(0, 19)}</p>
      ${pullThePlug ? '<p style="color: #ff4444;">⚠️ Pull-the-plug resume detected</p>' : ''}
    </div>

    <table>
      <thead>
        <tr>
          <th>Status</th>
          <th>Severity</th>
          <th>Key</th>
          <th>Message</th>
          <th>Fix Result</th>
        </tr>
      </thead>
      <tbody>
        ${tableRows}
      </tbody>
    </table>

    <div class="summary">
      <h2>Summary</h2>
      <div class="summary-grid">
        <div class="summary-item">
          <div class="count" style="color: #00ff88;">${summaryStats.ACCEPTED || 0}</div>
          <div class="label">Accepted</div>
        </div>
        <div class="summary-item">
          <div class="count" style="color: #ff4444;">${summaryStats.REJECTED || 0}</div>
          <div class="label">Rejected</div>
        </div>
        <div class="summary-item">
          <div class="count" style="color: #666;">${summaryStats.QUARANTINED || 0}</div>
          <div class="label">Quarantined</div>
        </div>
        <div class="summary-item">
          <div class="count">${tickets.length}</div>
          <div class="label">Total</div>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;

  writeFileSync(HTML_FILE, content, 'utf8');
  console.log(`[Reporter] Written HTML dashboard: ${HTML_FILE}`);
}

/**
 * Reporter: Generate morning report
 */
export function report(data) {
  console.log('[Reporter] Generating morning report...');

  writeMarkdownReport(data);
  writeHtmlDashboard(data);

  return {
    markdownFile: join(data.reportDir || DEFAULT_REPORT_DIR, MARKDOWN_BASENAME),
    htmlFile: join(data.reportDir || DEFAULT_REPORT_DIR, HTML_BASENAME)
  };
}
