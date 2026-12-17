import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { omegaBridge, buildTriagePrompt } from '../src/omega-bridge.mjs';

/**
 * Regression test for the Omega bridge command contract.
 *
 * Bug 2 was: OMEGA_MODEL_BASE_URL (the gateway base URL) was passed as the
 * --model value, which is wrong — the model NAME must go to --model, and the
 * base URL must be supplied as the OMEGA_MODEL_BASE_URL env var. The prompt
 * must also be passed as an argv element (execFileSync), not interpolated into
 * a shell string.
 *
 * We install a stub `omega` executable on PATH that records its argv + env, so
 * we can assert the exact command that would be run.
 */
async function withStubOmega(body) {
  const dir = mkdtempSync(join(tmpdir(), 'night-watch-omega-'));
  const bin = join(dir, 'omega');
  // Stub records argv + OMEGA_MODEL_BASE_URL then echoes a valid JSON ranking.
  const script = `#!/usr/bin/env node
const fs = require('fs');
const record = { argv: process.argv.slice(2), env: process.env.OMEGA_MODEL_BASE_URL || null };
fs.writeFileSync(${JSON.stringify(join(dir, 'called.json'))}, JSON.stringify(record));
console.log(JSON.stringify([{ id: 0, reason: 'stub' }]));
`;
  writeFileSync(bin, script, { mode: 0o755 });
  chmodSync(bin, 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}:${prevPath}`;
  try {
    return await body({ dir });
  } finally {
    process.env.PATH = prevPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('regression: omega receives the model NAME via --model and the base URL via env', async () => {
  await withStubOmega(async ({ dir }) => {
    const tickets = [
      { key: 'K1', severity: 'BLOCKER', type: 'BUG', message: 'always true' },
      { key: 'K2', severity: 'MAJOR', type: 'CODE_SMELL', message: 'TODO' }
    ];

    const ranked = await omegaBridge(tickets, {
      model: 'deepseek-v4-flash-0731:free',
      baseUrl: 'https://omega.example'
    });

    // The stub returned a valid ranking, so omegaBridge applies it.
    assert.equal(ranked.length, 2);

    const recorded = JSON.parse(readFileSync(join(dir, 'called.json'), 'utf8'));
    // --model must be the model name, not the base URL.
    assert.equal(recorded.argv.includes('deepseek-v4-flash-0731:free'), true);
    const modelIdx = recorded.argv.indexOf('--model');
    assert.ok(modelIdx !== -1, '--model flag present');
    assert.equal(recorded.argv[modelIdx + 1], 'deepseek-v4-flash-0731:free');

    // The base URL must be in the env, not in argv.
    assert.equal(recorded.argv.includes('https://omega.example'), false);
    assert.equal(recorded.env, 'https://omega.example');
  });
});

test('regression: default model is used when none is provided', async () => {
  await withStubOmega(async ({ dir }) => {
    const tickets = [{ key: 'K1', severity: 'MINOR', type: 'CODE_SMELL', message: 'x' }];
    await omegaBridge(tickets, { baseUrl: 'https://omega.example' });

    const recorded = JSON.parse(readFileSync(join(dir, 'called.json'), 'utf8'));
    const modelIdx = recorded.argv.indexOf('--model');
    assert.equal(recorded.argv[modelIdx + 1], 'deepseek-v4-flash-0731:free');
  });
});

test('buildTriagePrompt is a plain string (no shell metacharacters that break execFile)', () => {
  const prompt = buildTriagePrompt([{ key: 'K"1', severity: 'BLOCKER', message: 'a`b$c !' }], 1);
  assert.equal(typeof prompt, 'string');
  // The message content is preserved verbatim; execFile passes it as an argv
  // element, so quotes/backticks cannot be executed.
  assert.match(prompt, /a`b\$c !/);
});
