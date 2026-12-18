import { test } from 'node:test';
import assert from 'node:assert/strict';
import { omegaBridge, buildTriagePrompt, buildOmegaArgs, buildSpawnEnv, DEFAULT_MODEL, parseOmegaRanking } from '../src/omega-bridge.mjs';

const MODEL = 'deepseek-v4-flash-0731:free';
const BASE_URL = 'https://omega.example';
const FIXED_PATH = '/usr/local/bin:/usr/bin:/bin';

/**
 * Regression tests for the Omega bridge command contract.
 *
 * Bug 2 was: OMEGA_MODEL_BASE_URL (the gateway base URL) was passed as the
 * --model value. The model NAME must go to --model, the base URL must go in
 * env, and the prompt must be a single argv element (execFileSync, never a
 * shell-interpolated string). These are verified against the pure builders
 * the module actually uses to invoke Omega, so no PATH stub is needed.
 */

test('regression: --model gets the model NAME, not the base URL; base URL goes in env', () => {
  const prompt = 'fix it';
  const args = buildOmegaArgs(MODEL, prompt);

  const modelIdx = args.indexOf('--model');
  assert.ok(modelIdx !== -1, '--model flag present');
  assert.equal(args[modelIdx + 1], MODEL);

  // The base URL must never appear in argv.
  assert.equal(args.includes(BASE_URL), false);
  // The prompt is a single argv element (safe against shell quoting/injection).
  assert.equal(args[args.length - 1], prompt);

  const env = buildSpawnEnv({ OMEGA_MODEL_BASE_URL: BASE_URL });
  assert.equal(env.OMEGA_MODEL_BASE_URL, BASE_URL);
  assert.equal(env.PATH, FIXED_PATH);
});

test('regression: the module default model is used when the caller does not specify one', () => {
  // getOmegaRanking resolves `model = DEFAULT_MODEL` before building args, so
  // the argv should contain the default model name, never undefined.
  const args = buildOmegaArgs(DEFAULT_MODEL, 'fix it');
  const modelIdx = args.indexOf('--model');
  assert.ok(modelIdx !== -1);
  assert.equal(args[modelIdx + 1], DEFAULT_MODEL);
  assert.equal(DEFAULT_MODEL, 'deepseek-v4-flash-0731:free');
});

test('regression: buildSpawnEnv fixes PATH and merges over process.env', () => {
  const env = buildSpawnEnv();
  assert.equal(env.PATH, FIXED_PATH);
  // Existing env vars are preserved.
  assert.equal(env.HOME, process.env.HOME);
});

test('buildTriagePrompt is a plain string (no shell metacharacters that break execFile)', () => {
  const prompt = buildTriagePrompt([{ key: 'K"1', severity: 'BLOCKER', message: 'a`b$c !' }], 1);
  assert.equal(typeof prompt, 'string');
  // The message content is preserved verbatim; execFile passes it as an argv
  // element, so quotes/backticks cannot be executed.
  assert.match(prompt, /a`b\$c !/);
});

test('omegaBridge with forceDeterministic returns tickets unchanged (no spawn)', async () => {
  const tickets = [{ key: 'K1', severity: 'BLOCKER', type: 'BUG', message: 'x' }];
  const out = await omegaBridge(tickets, { forceDeterministic: true });
  assert.deepEqual(out, tickets);
});

test('omegaBridge calls onStatus with deterministic when forceDeterministic', async () => {
  const tickets = [{ key: 'K1', severity: 'BLOCKER', type: 'BUG', message: 'x' }];
  const statuses = [];
  const out = await omegaBridge(tickets, {
    forceDeterministic: true,
    onStatus: s => statuses.push(s)
  });
  assert.deepEqual(out, tickets);
  assert.deepEqual(statuses, ['deterministic']);
});

test('parseOmegaRanking accepts a bare JSON array', () => {
  const out = '[{"id":0,"reason":"first"},{"id":1,"reason":"second"}]';
  assert.deepEqual(parseOmegaRanking(out), [
    { id: 0, reason: 'first' },
    { id: 1, reason: 'second' }
  ]);
});

test('parseOmegaRanking unwraps an envelope with fenced JSON in content', () => {
  const output = JSON.stringify({
    content: 'Here is the ranking:\n```json\n[{"id":2,"reason":"third"}]\n```\n',
    other: 'metadata'
  });
  assert.deepEqual(parseOmegaRanking(output), [{ id: 2, reason: 'third' }]);
});

test('parseOmegaRanking returns null for garbage', () => {
  assert.equal(parseOmegaRanking('this is not JSON at all'), null);
  assert.equal(parseOmegaRanking(''), null);
  assert.equal(parseOmegaRanking(JSON.stringify({ content: 'no brackets here' })), null);
  assert.equal(parseOmegaRanking('{ "not": "an array" }'), null);
});
