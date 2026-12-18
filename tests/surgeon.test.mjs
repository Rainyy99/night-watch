import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';

const GIT = process.env.GIT_BIN || '/usr/bin/git';

/** Run git with -c user.name/user.email for the temp repo commits. */
function git(repo, ...args) {
  return execFileSync(GIT, ['-C', repo, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: { ...process.env, PATH: '/usr/local/bin:/usr/bin:/bin' }
  });
}

/** Build a temp git repo with one committed file (branch main, fallback init). */
function makeTempRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'night-watch-surgeon-repo-'));
  try {
    // Default branch: main; fall back to plain init if -b isn't supported.
    try {
      execFileSync(GIT, ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    } catch (e) {
      execFileSync(GIT, ['init'], { cwd: repo, stdio: 'ignore' });
    }
    writeFileSync(join(repo, 'target.txt'), 'line one\nline two\n', 'utf8');
    git(repo, 'add', 'target.txt');
    git(repo, '-c', 'user.name=Tester', '-c', 'user.email=tester@localhost', 'commit', '-m', 'initial');
    return repo;
  } catch (e) {
    rmSync(repo, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Write a fake tirion executable. Its behavior is chosen at RUNTIME by env
 * FAKE_TIRION_MODE: 'change' appends a line to target.txt in its cwd, 'none'
 * (default) does nothing.
 */
function makeFakeTirion(binPath) {
  const script = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const mode = process.env.FAKE_TIRION_MODE || 'none';
if (mode === 'change') {
  const f = path.join(process.cwd(), 'target.txt');
  fs.appendFileSync(f, 'fixed line\\n');
}
process.stdout.write('fake tirion ok');
`;
  writeFileSync(binPath, script, { mode: 0o755 });
}

/** Build the shared fake tirion, set TIRION_BIN, then import surgeon once. */
const fakeTirion = join(mkdtempSync(join(tmpdir(), 'nw-fake-tirion-')), 'fake-tirion');
makeFakeTirion(fakeTirion);
process.env.TIRION_BIN = fakeTirion;
// Dynamic import AFTER setting TIRION_BIN so the module resolves the fake binary.
const surgeon = await import('../src/surgeon.mjs');

/** Build the options object shared by the surgeon applyFix tests. */
function makeOptions(repo) {
  return {
    baseRepoPath: repo,
    diffSizeCap: 100,
    protectedPaths: ['README.md', '.github'],
    worktreeBasePath: join(tmpdir(), `nw-worktrees-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  };
}

test('surgeon applyFix success: creates worktree/branch, finalizeFix accepted commits', async () => {
  const repo = makeTempRepo();
  process.env.FAKE_TIRION_MODE = 'change';
  const options = makeOptions(repo);
  const ticketId = 'AW7vX2h4kQ1z9a8LmNpQr';

  try {
    const result = await surgeon.applyFix(ticketId, 'fix it', options);

    assert.equal(result.success, true, `expected success, got: ${JSON.stringify(result)}`);
    assert.ok(result.worktreeDir, 'worktreeDir present');
    const branch = `fix-${ticketId}`;
    assert.equal(result.branchName, branch);
    assert.ok(result.diffStat.changes > 0, 'diff stat changes > 0');

    // Worktree dir exists and branch exists.
    assert.ok(existsSync(result.worktreeDir), 'worktree dir exists after applyFix');
    const branches = git(repo, 'branch', '--list', branch);
    assert.match(branches, new RegExp(branch), 'branch exists after applyFix');

    // Finalize accepted => commit.
    const fin = surgeon.finalizeFix({
      baseRepoPath: repo,
      worktreeDir: result.worktreeDir,
      branchName: result.branchName,
      accepted: true,
      ticketId
    });
    assert.equal(fin.committed, true);
    assert.equal(fin.worktreeRemoved, true);

    // Worktree dir gone, branch still exists.
    assert.equal(existsSync(result.worktreeDir), false, 'worktree removed after finalize');
    assert.match(git(repo, 'branch', '--list', branch), new RegExp(branch), 'branch kept after accepted commit');

    // Branch tip differs from main and the diff is non-empty.
    const revMain = git(repo, 'rev-parse', 'main').trim();
    const revBranch = git(repo, 'rev-parse', branch).trim();
    assert.notEqual(revMain, revBranch, 'branch tip differs from main');
    const stat = git(repo, 'diff', `main...${branch}`, '--stat');
    assert.ok(stat.trim().length > 0, 'git diff main...branch --stat non-empty');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    if (options.worktreeBasePath) rmSync(options.worktreeBasePath, { recursive: true, force: true });
  }
});

test('surgeon applyFix then finalizeFix accepted:false: worktree and branch gone', async () => {
  const repo = makeTempRepo();
  process.env.FAKE_TIRION_MODE = 'change';
  const options = makeOptions(repo);
  const ticketId = 'AW7vX2h4kQ1z9a8LmNpQs';

  try {
    const result = await surgeon.applyFix(ticketId, 'fix it', options);
    assert.equal(result.success, true);

    const fin = surgeon.finalizeFix({
      baseRepoPath: repo,
      worktreeDir: result.worktreeDir,
      branchName: result.branchName,
      accepted: false,
      ticketId
    });
    assert.equal(fin.committed, false);
    assert.equal(fin.worktreeRemoved, true);
    assert.equal(existsSync(result.worktreeDir), false, 'worktree gone');
    // Branch deleted (not accepted).
    const branches = git(repo, 'branch', '--list', result.branchName);
    assert.equal(branches.trim(), '', 'branch gone after rejected finalize');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(options.worktreeBasePath, { recursive: true, force: true });
  }
});

test('surgeon FAKE_TIRION_MODE=none: applyFix reports no changes, finalize accepted:false cleans up', async () => {
  const repo = makeTempRepo();
  process.env.FAKE_TIRION_MODE = 'none';
  const options = makeOptions(repo);
  const ticketId = 'AW7vX2h4kQ1z9a8LmNpQt';

  try {
    const result = await surgeon.applyFix(ticketId, 'do nothing', options);
    assert.equal(result.success, false);
    assert.match(result.error, /no changes/i);
    assert.ok(result.worktreeDir, 'worktreeDir present even when nothing changed');
    assert.ok(existsSync(result.worktreeDir), 'worktree exists (not deleted by applyFix)');

    const fin = surgeon.finalizeFix({
      baseRepoPath: repo,
      worktreeDir: result.worktreeDir,
      branchName: result.branchName,
      accepted: false,
      ticketId
    });
    assert.equal(fin.committed, false);
    assert.equal(existsSync(result.worktreeDir), false, 'worktree cleaned up');
    assert.equal(git(repo, 'branch', '--list', result.branchName).trim(), '', 'branch cleaned up');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(options.worktreeBasePath, { recursive: true, force: true });
  }
});
