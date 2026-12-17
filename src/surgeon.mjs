/**
 * Surgeon: Invokes Tirion headlessly as a subprocess worker.
 * Works in an isolated git worktree/branch per ticket.
 * Enforces diff-size cap and protected-paths list.
 */

import { execFileSync, execSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, renameSync } from 'fs';
import { join, dirname } from 'path';

const TIRION_CMD = 'tirion';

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
 * Check if a command is available
 */
function commandExists(cmd) {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore', env: buildSpawnEnv() });
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensure worktree directory exists
 */
function ensureWorktreeDir(basePath, worktreeName) {
  const dir = join(basePath, worktreeName);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Create a new git worktree for a ticket
 */
function createWorktree(basePath, ticketId, branchName) {
  const worktreeDir = ensureWorktreeDir(basePath, branchName);

  if (existsSync(worktreeDir)) {
    // Try to clean existing worktree
    try {
      execFileSync('git', ['worktree', 'remove', worktreeDir], { stdio: 'ignore', env: buildSpawnEnv() });
    } catch (e) {
      // Worktree might not exist or be clean
    }
  }

  // Create new worktree
  execFileSync('git', ['worktree', 'add', worktreeDir, branchName], {
    cwd: basePath,
    stdio: 'inherit',
    env: buildSpawnEnv()
  });

  return worktreeDir;
}

/**
 * Remove a worktree
 */
function removeWorktree(basePath, worktreeName) {
  const dir = join(basePath, worktreeName);
  try {
    execFileSync('git', ['worktree', 'remove', dir], { stdio: 'ignore', env: buildSpawnEnv() });
  } catch (e) {
    // Worktree might already be removed
  }
}

/**
 * Apply the fix using Tirion
 */
async function applyFix(ticketId, prompt, options = {}) {
  const {
    baseRepoPath,
    diffSizeCap,
    protectedPaths,
    dryRun = false,
    worktreeBasePath = '.night-watch-worktrees'
  } = options;

  const branchName = `fix-${ticketId}`;

  if (dryRun) {
    // Dry run: never touch git or run Tirion; still record a zero diff.
    console.log(`[Surgeon] Dry run: skipping worktree + Tirion invocation for ${ticketId}`);
    return {
      success: true,
      dryRun: true,
      message: 'Dry run mode - no changes applied',
      diffStat: { additions: 0, deletions: 0, changes: 0 },
      branchName
    };
  }

  const worktreeDir = createWorktree(baseRepoPath, ticketId, branchName);

  try {
    console.log(`[Surgeon] Applying fix for ${ticketId} in worktree ${branchName}`);

    // Check if tirion is available
    if (!commandExists(TIRION_CMD)) {
      throw new Error(`Tirion not found: ${TIRION_CMD}. Please install it first.`);
    }

    // Run Tirion in the worktree (argv array; no shell interpolation of the prompt)
    const tirionArgs = [TIRION_CMD, '--prompt', prompt];
    console.log(`[Surgeon] Invoking: ${tirionArgs.join(' ')}`);

    const output = execFileSync(TIRION_CMD, ['--prompt', prompt], {
      cwd: worktreeDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env: buildSpawnEnv()
    });

    // Calculate diff stats
    const diffStat = calculateDiffStat(worktreeDir, baseRepoPath, branchName);

    // Check protected paths
    const violations = checkProtectedPaths(worktreeDir, protectedPaths || []);
    if (violations.length > 0) {
      console.log(`[Surgeon] Protected path violations: ${violations.join(', ')}`);
      return {
        success: false,
        violations,
        diffStat,
        message: 'Protected path changes detected'
      };
    }

    // Check diff size cap
    if (diffStat.changes > diffSizeCap) {
      console.log(`[Surgeon] Diff size ${diffStat.changes} exceeds cap ${diffSizeCap}`);
      return {
        success: false,
        message: `Diff size ${diffStat.changes} exceeds cap ${diffSizeCap}`,
        diffStat
      };
    }

    console.log(`[Surgeon] Fix applied successfully: ${diffStat.changes} changes`);

    return {
      success: true,
      diffStat,
      output,
      worktreeDir,
      branchName
    };

  } catch (error) {
    console.error(`[Surgeon] Fix failed: ${error.message}`);
    return {
      success: false,
      error: error.message,
      worktreeDir
    };
  } finally {
    // Cleanup worktree
    try {
      removeWorktree(worktreeBasePath, branchName);
    } catch (e) {
      console.warn(`[Surgeon] Failed to remove worktree: ${e.message}`);
    }
  }
}

/**
 * Calculate diff statistics between worktree and base
 */
function calculateDiffStat(worktreeDir, baseRepoPath, branchName) {
  try {
    const diffOutput = execSync(`git diff --stat`, {
      cwd: worktreeDir,
      stdio: 'pipe',
      encoding: 'utf8',
      env: buildSpawnEnv()
    });

    const lines = diffOutput.trim().split('\n');
    const stats = { additions: 0, deletions: 0, changes: 0 };

    lines.forEach(line => {
      if (line.match(/^\d+/)) {
        const parts = line.trim().split(/\s+/);
        const additions = Number.parseInt(parts[parts.length - 2], 10) || 0;
        const deletions = Number.parseInt(parts[parts.length - 1], 10) || 0;
        stats.additions += additions;
        stats.deletions += deletions;
        stats.changes += additions + deletions;
      }
    });

    return stats;
  } catch (e) {
    return { additions: 0, deletions: 0, changes: 0 };
  }
}

/**
 * Check for protected path changes
 */
function checkProtectedPaths(worktreeDir, protectedPaths) {
  const violations = [];

  for (const path of protectedPaths) {
    try {
      const diffOutput = execSync(`git diff --name-only HEAD`, {
        cwd: worktreeDir,
        stdio: 'pipe',
        encoding: 'utf8',
        env: buildSpawnEnv()
      });

      const changedFiles = diffOutput.trim().split('\n');
      if (changedFiles.some(f => f.startsWith(path))) {
        violations.push(path);
      }
    } catch (e) {
      // Ignore errors
    }
  }

  return violations;
}

/**
 * Export functions
 */
export { applyFix, commandExists, createWorktree, removeWorktree };
