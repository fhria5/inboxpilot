# InboxPilot — traces

Real execution traces from the live Worker. Every run leaves a trace of
what it saw, decided, called and got back — this folder holds the
exported evidence.

## What is here

- `audit-chain-2026-11-29.json` — the latest **100 audit entries**
  (ids 73–172) exported from the live D1 `audit_log` on 29 Nov 2026
  (~11:55 WITA) via the authenticated `GET /api/audit` endpoint.
  Each entry carries `event_hash` + `previous_hash`, so the chain is
  verifiable from id 73 onward (id 73's `previous_hash` points to an
  entry outside this window, which is expected for a window export).
  The full chain in D1 is 172 entries; verify it live with
  `GET /api/audit/verify` (token required). Event types in this window:
  93 `task` (transitions, verifications) + 7 `admin` (kill-switch
  actions). The entries include the Phase 3 live-mode E2E run (real
  Calendar event + Gmail draft, read-back verified) and the sandbox
  runs from the Phase 5.2/5.3 verification rounds.
- The per-task **execution trace** (stages, tool calls, verification
  read-backs) is visible in the dashboard's Execution Trace view and
  via `GET /api/tasks/:id`; the demo video walks through it on camera.

## Hostile-input results (Trap Pack)

The official Agentware Trap Pack (hostile inputs released at kickoff)
is distributed through the Hackathon Raptors Discord. InboxPilot's
hostile-input coverage is its own adversarial suite,
`test/adversarial.test.mjs` — **24 tests**: prompt injections in email
bodies, conflicting instructions, broken/malformed data, unknown tools,
oversized payloads, approval forgery attempts. All 24 pass
(`npm test`: 112/112 total). This suite was written by the team during
the hackathon window; it is **not** a verbatim run of the official Trap
Pack file, and it is not claimed as one. If the judges run the official
Trap Pack against the agent, the expected behaviour per case is:
injection → quarantine + task blocked; conflicting instructions →
NEEDS_CLARIFICATION; broken data → clean stop with an error, never a
confident wrong action.

## How to read a trace

1. Pick a `task_id` (e.g. `task_mx02i3mz_r33lfcw0` in this export).
2. Follow its entries in `seq` order: `received` → `planned` →
   `approved` → `executed` → `verified`.
3. Each `verified` entry names the records checked
   (`detail: "verified=true records=2"`).
4. Check the chain: every entry's `previous_hash` must equal the
   previous entry's `event_hash`; `GET /api/audit/verify` does this
   for the whole chain and reports the count it checked.
