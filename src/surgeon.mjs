/**
 * Surgeon: Invokes Tirion headlessly as a subprocess worker.
 * Works in an isolated git worktree/branch per ticket.
 * Enforces diff-size cap and protected-paths list.
 *
 * applyFix NEVER deletes the worktree: the caller decides whether to keep it
 * (evidence for an accepted fix) or tear it down via finalizeFix.
 */

import { execFileSync } from 'child_process';
import { existsSync, readFileSync, mkdirSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';

// Absolute paths to external commands so no PATH lookup ever happens for them
// (SonarQube S4036). Overridable via env for other install locations.
const TIRION_BIN = process.env.TIRION_BIN || join(homedir(), '.local', 'bin', 'tirion');
const GIT_BIN = process.env.GIT_BIN || '/usr/bin/git';

const COMMIT_AUTHOR_NAME = 'Night Watch';
const COMMIT_AUTHOR_EMAIL = 'night-watch@localhost';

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
 * Sanitize a branch name: characters outside [A-Za-z0-9._-] become '-'.
 * @param {string} name raw branch name
 * @returns {string} git-safe branch name
 */
function sanitizeBranchName(name) {
  return String(name).replace(/[^A-Za-z0-9._-]/g, '-');
}

/**
 * Resolve the worktree directory for a ticket branch.
 * Lives under worktreeBasePath (a sibling of the target repo, never inside it),
 * one subdirectory per branch: <worktreeBase>/<branchName>.
 * @param {object} options resolved applyFix options
 */
function resolveWorktreeDir(options) {
  const branchName = sanitizeBranchName(`fix-${options.ticketId}`);
  const worktreeBase = options.worktreeBasePath
    || join(dirname(options.baseRepoPath || ''), '.night-watch-worktrees');
  return {
    branchName,
    worktreeBase,
    worktreeDir: join(worktreeBase, branchName)
  };
}

/**
 * Best-effort clean any leftovers of a previous attempt for the same ticket so a
 * rerun is idempotent: force-remove the worktree, delete the dir if still here,
 * delete the branch, and prune stale worktree metadata.
 * All steps ignore errors.
 */
function cleanupWorktree(baseRepoPath, worktreeDir, branchName) {
  try {
    execFileSync(GIT_BIN, ['-C', baseRepoPath, 'worktree', 'remove', '--force', worktreeDir], {
      stdio: 'ignore',
      env: buildSpawnEnv()
    });
  } catch (e) {
    // Worktree may not exist or already be removed
  }

  try {
    if (existsSync(worktreeDir)) {
      rmSync(worktreeDir, { recursive: true, force: true });
    }
  } catch (e) {
    // Best effort
  }

  try {
    execFileSync(GIT_BIN, ['-C', baseRepoPath, 'branch', '-D', branchName], {
      stdio: 'ignore',
      env: buildSpawnEnv()
    });
  } catch (e) {
    // Branch may not exist
  }

  try {
    execFileSync(GIT_BIN, ['-C', baseRepoPath, 'worktree', 'prune'], {
      stdio: 'ignore',
      env: buildSpawnEnv()
    });
  } catch (e) {
    // Best effort
  }
}

/**
 * Create a git worktree at <branch> checked out from HEAD.
 * The parent dir must already exist; the worktree dir itself is created by git.
 * @param {string} baseRepoPath target repo
 * @param {string} worktreeDir    absolute worktree path
 * @param {string} branchName     branch to create (with -b)
 */
function createWorktree(baseRepoPath, worktreeDir, branchName) {
  execFileSync(GIT_BIN, ['worktree', 'add', '-b', branchName, worktreeDir, 'HEAD'], {
    cwd: baseRepoPath,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: buildSpawnEnv()
  });
  return worktreeDir;
}

/**
 * Parse `git diff --numstat HEAD` output into { additions, deletions, changes }.
 * A '-' column (binary file) counts as one change.
 * Returns null when the diff could not be read.
 */
function parseNumstat(output) {
  const stats = { additions: 0, deletions: 0, changes: 0 };
  for (const line of output.split('\n')) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (!m) continue;
    const additions = m[1] === '-' ? 1 : Number.parseInt(m[1], 10);
    const deletions = m[2] === '-' ? 1 : Number.parseInt(m[2], 10);
    stats.additions += additions;
    stats.deletions += deletions;
    stats.changes += additions + deletions;
  }
  return stats;
}

/**
 * Calculate diff statistics in the worktree relative to HEAD (the branch started
 * at the same commit as HEAD).
 *   - tracked changes: `git diff --numstat HEAD` (binary '-' counts as 1 change)
 *   - untracked files (`git status --porcelain` '??' lines) add their line count
 *     (read the file; on error count 1)
 * Also computes changedFiles = tracked changed names + untracked paths.
 * @param {string} worktreeDir
 * @returns {{additions:number, deletions:number, changes:number, changedFiles:string[]}}
 */
function calculateDiffStat(worktreeDir) {
  const stats = { additions: 0, deletions: 0, changes: 0 };
  const changedFiles = [];

  try {
    const numstat = execFileSync(GIT_BIN, ['diff', '--numstat', 'HEAD'], {
      cwd: worktreeDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env: buildSpawnEnv()
    });
    const parsed = parseNumstat(numstat);
    stats.additions += parsed.additions;
    stats.deletions += parsed.deletions;
    stats.changes += parsed.changes;
  } catch (e) {
    // No tracked changes
  }

  try {
    const numstat = execFileSync(GIT_BIN, ['diff', '--name-only', 'HEAD'], {
      cwd: worktreeDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env: buildSpawnEnv()
    });
    for (const file of numstat.split('\n')) {
      const trimmed = file.trim();
      if (trimmed) changedFiles.push(trimmed);
    }
  } catch (e) {
    // Ignore
  }

  try {
    const status = execFileSync(GIT_BIN, ['status', '--porcelain'], {
      cwd: worktreeDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env: buildSpawnEnv()
    });
    for (const line of status.split('\n')) {
      if (!line.startsWith('?? ')) continue;
      const file = line.slice(3).trim();
      if (!file) continue;
      changedFiles.push(file);
      let lineCount = 1;
      try {
        const content = readFileSync(join(worktreeDir, file), 'utf8');
        const n = content.split('\n').length;
        lineCount = n > 0 ? n : 1;
      } catch (e) {
        lineCount = 1;
      }
      stats.additions += lineCount;
      stats.changes += lineCount;
    }
  } catch (e) {
    // Ignore
  }

  return { ...stats, changedFiles };
}

/**
 * Check for protected path changes against the changed-file list.
 * A file violates if it equals a protected path or starts with protectedPath + '/'.
 * @param {string[]} changedFiles list of changed/added file paths
 * @param {string[]} protectedPaths list of protected paths
 * @returns {string[]} violating protected paths
 */
function checkProtectedPaths(changedFiles, protectedPaths) {
  const violations = [];
  for (const protectedPath of protectedPaths || []) {
    const matches = changedFiles.some(f => f === protectedPath || f.startsWith(`${protectedPath}/`));
    if (matches) violations.push(protectedPath);
  }
  return violations;
}

/**
 * Apply the fix using Tirion in an isolated worktree/branch.
 * NEVER deletes the worktree; call finalizeFix to commit + tear down.
 *
 * @param {string} ticketId ticket identifier (used for branch name)
 * @param {string} prompt    prompt passed to Tirion
 * @param {object} [options]
 * @param {string} options.baseRepoPath   target repo root
 * @param {number} options.diffSizeCap    max allowed changes
 * @param {string[]} options.protectedPaths paths that must not be changed
 * @param {boolean} options.dryRun        skip git + Tirion
 * @param {string} options.worktreeBasePath base dir for worktrees (default: sibling of repo)
 * @param {number} options.tirionTimeoutMs Tirion subprocess timeout (default 15 min)
 */
export async function applyFix(ticketId, prompt, options = {}) {
  const {
    baseRepoPath,
    diffSizeCap,
    protectedPaths,
    dryRun = false,
    worktreeBasePath,
    tirionTimeoutMs = 15 * 60 * 1000
  } = options;

  const { branchName, worktreeBase, worktreeDir } = resolveWorktreeDir({
    ticketId,
    baseRepoPath,
    worktreeBasePath
  });

  if (dryRun) {
    // Dry run: never touch git or run Tirion; still record a zero diff.
    console.log(`[Surgeon] Dry run: skipping worktree + Tirion invocation for ${ticketId}`);
    return {
      success: true,
      dryRun: true,
      message: 'Dry run mode - no changes applied',
      diffStat: { additions: 0, deletions: 0, changes: 0 },
      changedFiles: [],
      branchName
    };
  }

  try {
    // Create the parent dir, but NOT the worktree dir itself (git creates it).
    mkdirSync(worktreeBase, { recursive: true });

    // Idempotent rerun: clear leftovers from a previous attempt for this ticket.
    cleanupWorktree(baseRepoPath, worktreeDir, branchName);

    console.log(`[Surgeon] Applying fix for ${ticketId} in worktree ${branchName}`);
    createWorktree(baseRepoPath, worktreeDir, branchName);

    // Check if tirion is available (absolute path, no PATH lookup)
    if (!commandExists(TIRION_BIN)) {
      throw new Error(`Tirion not found: ${TIRION_BIN}. Please install it first.`);
    }

    // Run Tirion in the worktree (argv array; no shell interpolation of the prompt)
    console.log(`[Surgeon] Invoking: ${TIRION_BIN} --prompt <task>`);

    const outputRaw = execFileSync(TIRION_BIN, ['--prompt', prompt], {
      cwd: worktreeDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: tirionTimeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      env: buildSpawnEnv()
    });

    // Calculate diff stats (tracked + untracked)
    const { additions, deletions, changes, changedFiles } = calculateDiffStat(worktreeDir);
    const diffStat = { additions, deletions, changes };

    if (changes === 0) {
      console.log(`[Surgeon] Tirion made no changes for ${ticketId}`);
      return {
        success: false,
        error: 'Tirion made no changes',
        diffStat,
        changedFiles,
        worktreeDir,
        branchName
      };
    }

    // Check protected paths
    const violations = checkProtectedPaths(changedFiles, protectedPaths);
    if (violations.length > 0) {
      console.log(`[Surgeon] Protected path violations: ${violations.join(', ')}`);
      return {
        success: false,
        violations,
        message: 'Protected path changes detected',
        diffStat,
        changedFiles,
        worktreeDir,
        branchName
      };
    }

    // Check diff size cap
    if (changes > diffSizeCap) {
      console.log(`[Surgeon] Diff size ${changes} exceeds cap ${diffSizeCap}`);
      return {
        success: false,
        message: `Diff size ${changes} exceeds cap ${diffSizeCap}`,
        diffStat,
        changedFiles,
        worktreeDir,
        branchName
      };
    }

    console.log(`[Surgeon] Fix applied successfully: ${changes} changes`);
    const output = outputRaw.length > 4000 ? outputRaw.slice(-4000) : outputRaw;

    return {
      success: true,
      diffStat,
      changedFiles,
      worktreeDir,
      branchName,
      output
    };

  } catch (error) {
    console.error(`[Surgeon] Fix failed: ${error.message}`);
    return {
      success: false,
      error: error.message,
      worktreeDir,
      branchName
    };
  }
}

/**
 * Finalize an attempt: optionally commit the fix to the branch, then always tear
 * the worktree down. Never merges, never pushes.
 *
 * @param {object} args
 * @param {string} args.baseRepoPath target repo root
 * @param {string} args.worktreeDir  worktree directory (may not exist in dry-run)
 * @param {string} args.branchName   fix branch
 * @param {boolean} args.accepted    whether the gate accepted the fix
 * @param {string} args.ticketId     ticket id (used in commit message + branch)
 * @returns {{committed:boolean, branchName:string, worktreeRemoved:true}}
 */
export function finalizeFix({ baseRepoPath, worktreeDir, branchName, accepted, ticketId }) {
  let committed = false;

  try {
    // Have changes? `git status --porcelain` non-empty.
    let hasChanges = false;
    try {
      const status = execFileSync(GIT_BIN, ['status', '--porcelain'], {
        cwd: worktreeDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        env: buildSpawnEnv()
      });
      hasChanges = status.trim().length > 0;
    } catch (e) {
      hasChanges = false; // worktree may already be gone (e.g. dry-run)
    }

    if (accepted && hasChanges && existsSync(worktreeDir)) {
      execFileSync(GIT_BIN, ['add', '-A'], {
        cwd: worktreeDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildSpawnEnv()
      });
      execFileSync(GIT_BIN, [
        '-c', `user.name=${COMMIT_AUTHOR_NAME}`,
        '-c', `user.email=${COMMIT_AUTHOR_EMAIL}`,
        'commit', '-m', `fix: ${ticketId} (Night Watch)`
      ], {
        cwd: worktreeDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildSpawnEnv()
      });
      committed = true;
    }
  } catch (error) {
    console.error(`[Surgeon] Commit failed: ${error.message}`);
    committed = false;
  }

  // Remove the worktree (best effort) + recursive dir fallback.
  try {
    execFileSync(GIT_BIN, ['-C', baseRepoPath, 'worktree', 'remove', '--force', worktreeDir], {
      stdio: 'ignore',
      env: buildSpawnEnv()
    });
  } catch (e) {
    try {
      if (existsSync(worktreeDir)) {
        rmSync(worktreeDir, { recursive: true, force: true });
      }
    } catch (e2) {
      // Best effort
    }
  }

  // If not accepted (or accepted with no commit), delete the branch too.
  if (!accepted || !committed) {
    try {
      execFileSync(GIT_BIN, ['-C', baseRepoPath, 'branch', '-D', branchName], {
        stdio: 'ignore',
        env: buildSpawnEnv()
      });
    } catch (e) {
      // Branch may not exist
    }
  }

  return { committed, branchName, worktreeRemoved: true };
}

/**
 * Export helpers
 */
export {
  commandExists,
  createWorktree,
  calculateDiffStat,
  checkProtectedPaths,
  sanitizeBranchName,
  resolveWorktreeDir
};
