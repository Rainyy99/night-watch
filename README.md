# 🌙 Night Watch — no merge without proof

An overnight agent crew that works a **SonarQube Cloud** issue queue on a target repo while you sleep. Six agents run unattended for hours, triage issues, fix them one per isolated branch, prove each fix with tests + a quality gate, and never merge anything to `main` automatically.

> **Other AI tools used:** This project is orchestrated with **Muse** for the crew workflow. Tirion (this agent) does the actual fixing; Omega runs the triage ranking agent.

## Architecture

A crew of focused agents, each in `src/`:

| Agent | File | Role |
|-------|------|------|
| **Scout** | `src/scout.mjs` | Fetch open issues from the SonarQube Cloud public API (`/api/issues/search`), rank by severity (`BLOCKER > CRITICAL > MAJOR > MINOR > INFO`) then by type, produce a ticket list. Supports a local fixture file for offline/tests. |
| **Surgeon** | `src/surgeon.mjs` | Invokes **Tirion** headlessly as a subprocess worker (`tirion --prompt <task>`) inside an isolated git worktree/branch per ticket. Enforces a diff-size cap and a protected-paths list. Dry-run mode skips the subprocess entirely. |
| **Omega Bridge** | `src/omega-bridge.mjs` | Calls **Omega** headlessly (`omega chat --backend gateway --model <model> --json <prompt>`) for triage ranking rationale (one-line reason per ticket). Gracefully falls back to deterministic severity ranking if Omega is unavailable. |
| **Gatekeeper** | `src/gatekeeper.mjs` | Runs the target repo's test command, checks the Sonar quality gate via the public API (`/api/qualitygates/project_status`), and returns `ACCEPTED` **only** if tests pass **and** the gate is `OK` or `WARN`. **Never merges.** |
| **Reporter** | `src/reporter.mjs` | Writes the morning report: Markdown + a static dark-themed HTML dashboard (ticket table with states, evidence links, run duration, pull-the-plug resume note). |
| **Crew** | `src/crew.mjs` | The orchestrator: `scout → surgeon → gatekeeper → reporter`, records every event with a timestamp into `run-log.jsonl`, resumes after pull-the-plug, and runs dependency/flaky-test rerun checks when the queue empties instead of fake busywork. |

### Ticket state machine

```
QUEUED → FIXING → TESTING → SONAR_CHECK → ACCEPTED
   │        │          │           │
   │        └── REJECTED ─────────┘      (tests fail / gate fails / fix fails)
   │              │
   └── after MAX_RETRIES rejections → QUARANTINED
```

State is checkpointed to `night-watch.state.json` with an atomic tmp+rename write. If the machine is "pulled the plug" (killed, power loss), the crew resumes from the last checkpoint — no lost or double-processed tickets.

## How it works

1. **Scout** queries SonarQube Cloud for unresolved issues on the project and ranks them.
2. **Omega** gives a triage rationale for the top tickets (or deterministic ranking kicks in).
3. For each ticket, **Surgeon** creates an isolated git worktree/branch (named `fix-<ticketId>`) and asks Tirion to fix it. The diff must stay under `caps.diffSizeCap` and must not touch `caps.protectedPaths`.
4. **Gatekeeper** runs the repo test command and checks the Sonar quality gate. A fix is `ACCEPTED` only with passing tests **and** a `OK`/`WARN` gate.
5. **Reporter** writes the morning Markdown report + HTML dashboard to `reports/`.
6. Every step is appended with a timestamp to `run-log.jsonl` for the ≥6h unattended run log.

When a fix is accepted, **Surgeon** commits it to the `fix-<ticketId>` branch in the target repo (author **Night Watch**, message `fix: <ticketId> (Night Watch)`). The branch stays in the repo as evidence and is **never merged into `main`** and never pushed automatically. When a fix is rejected, its worktree and branch are cleaned up.

### Watch phase (overnight idle)

Once the initial queue has been processed, the crew does **not** exit while the shift timeout is still ahead: it enters a **watch phase** that runs until `timeoutMinutes` elapses. Each `watchIntervalMinutes` (default 15) the crew re-scouts the Sonar project, counts open issues and requeues any new or previously-rejected ones (processing them with the normal surgeon/gatekeeper path), and reruns the configured `testCommand` once as a flaky-test rerun — recording a `WATCH_CYCLE` run-log event with `openIssues`, `newIssues` and `testPassed`. A failing test rerun never crashes the watch phase. Dry runs always skip the watch phase.

## Requirements

- **Node.js 24+** (built-ins only, zero npm dependencies)
- `tirion` CLI on `PATH` for real fixes
- `omega` CLI + `OMEGA_MODEL_BASE_URL` for triage ranking (optional; deterministic fallback)
- A SonarQube Cloud project key

## Setup

```bash
cp night-watch.config.example.json night-watch.config.json
# then edit night-watch.config.json:
#   targetRepoPath  – path to the repo the crew fixes
#   sonarProjectKey – your SonarQube Cloud project key
#   testCommand     – test command to run in the target repo
#   caps.*          – diff cap + protected paths (safety)
```

## Run

```bash
npm start            # node src/crew.mjs — live run
node src/crew.mjs --fixture fixtures/sonar-issues.json --dry-run   # offline demo
node src/crew.mjs --fixture fixtures/sonar-issues.json --dry-run --max-tickets 2   # only 2 tickets
node --test          # run the test suite
```

### CLI flags

- `--fixture <path>` — load issues from a local file instead of the live Sonar API.
- `--dry-run` — skip Tirion subprocess, git worktrees, tests and the live Sonar API.
- `--max-tickets N` — stop starting new tickets once `N` have been processed (`0` = unlimited).
- `--timeout N` / `--timeout-minutes N` — stop the run after `N` minutes (checked before each ticket, not only after the previous one finishes).

### Offline dry-run demo

```bash
node src/crew.mjs --fixture fixtures/sonar-issues.json --dry-run
```

Uses the 5-issue fixture, skips Tirion subprocess, git worktrees, test execution and the live Sonar API, and still produces a morning report in `reports/`.

## Pull-the-plug test

Kill the crew mid-run (Ctrl+C / `kill` / unplug), then restart it:

```bash
npm start
```

The crew loads `night-watch.state.json`, detects the prior checkpoint, resumes from the last recorded ticket state, and the report notes the pull-the-plug resume. The atomic tmp+rename checkpoint ensures the state file is never corrupted.

## Safety rules

- **No auto-merge** — the crew never pushes to or merges into `main`.
- **Diff size cap** — a fix exceeding `caps.diffSizeCap` is rejected.
- **Protected paths** — `caps.protectedPaths` (e.g. `README.md`, `LICENSE`, `.github`, `docs`) may not be touched.
- **Retry budget** — a ticket that keeps failing is quarantined after the retry budget is exhausted, not looped forever.
- **Evidence** — a fix is only `ACCEPTED` with passing tests and an `OK`/`WARN` quality gate.

## Test suite

`tests/` uses `node:test` with no external dependencies:

- `state.test.mjs` — state machine transitions, invalid-transition rejection, checkpoint resume, retry budget → `QUARANTINED`
- `scout.test.mjs` — fixture ranking, loadFixture error handling, issue summary
- `gatekeeper.test.mjs` — verdict logic (injected test runner + quality gate)
- `reporter.test.mjs` — Markdown + HTML output contains ticket states, pull-the-plug note

Run with `npm test` (=`node --test tests/*.test.mjs`). All state/report tests use isolated temp directories; no state leaks between runs.
