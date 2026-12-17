/**
 * Surgeon: Invokes Tirion headlessly as a subprocess worker.
 * Works in an isolated git worktree/branch per ticket.
 * Enforces diff-size cap and protected-paths list.
 */

import { execFileSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, renameSync } from 'fs';
import { join, dirname } from 'path';

// Absolute paths to external commands so no PATH lookup ever happens for them
// (SonarQube S4036). Overridable via env for other install locations.
const TIRION_BIN = process.env.TIRION_BIN || '/home/hatch/.local/bin/tirion';
const GIT_BIN = '/usr/bin/git';

/**
 * Build an explicit env for every subprocess with a fixed, controlled PATH so
 * the PATH cannot be influenced by an untrusted environment (SonarQube S4036).
 * Kept as defense in depth; commands are also invoked by absolute path.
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
 * Check if a command is available by verifying the absolute binary exists.
 * No PATH lookup is performed (SonarQube S4036).
 */
function commandExists(binPath) {
  return existsSync(binPath);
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
      execFileSync(GIT_BIN, ['worktree', 'remove', worktreeDir], { stdio: 'ignore', env: buildSpawnEnv() });
    } catch (e) {
      // Worktree might not exist or be clean
    }
  }

  // Create new worktree
  execFileSync(GIT_BIN, ['worktree', 'add', worktreeDir, branchName], {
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
    execFileSync(GIT_BIN, ['worktree', 'remove', dir], { stdio: 'ignore', env: buildSpawnEnv() });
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

    // Check if tirion is available (absolute path, no PATH lookup)
    if (!commandExists(TIRION_BIN)) {
      throw new Error(`Tirion not found: ${TIRION_BIN}. Please install it first.`);
    }

    // Run Tirion in the worktree (argv array; no shell interpolation of the prompt)
    const tirionArgs = [TIRION_BIN, '--prompt', prompt];
    console.log(`[Surgeon] Invoking: ${tirionArgs.join(' ')}`);

    const output = execFileSync(TIRION_BIN, ['--prompt', prompt], {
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
    const diffOutput = execFileSync(GIT_BIN, ['diff', '--stat'], {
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
      const diffOutput = execFileSync(GIT_BIN, ['diff', '--name-only', 'HEAD'], {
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
