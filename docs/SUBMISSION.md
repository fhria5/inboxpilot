# InboxPilot — Agentware 2026 Submission Checklist

- **Competition:** Agentware 2026 (Hackathon Raptors), 72h window
- **Track:** Inbox & Calendar
- **Freeze:** 1 Dec 2026, 02:00 WITA — no code changes after this.
- **Submit target:** 30 Nov 2026 (per owner plan)

## Done

- [x] Public GitHub repo with OSI license: https://github.com/fhria5/inboxpilot (MIT, `LICENSE` at root)
- [x] All code written inside the 72h window (clean-room rebuild; design reused, code newly written; the pre-kickoff `inbox-sentinel` project is a separate codebase and was never copied from)
- [x] `README.md` accurate: architecture, 12 components, Phases 1–5.1, security bonuses, "how judges run it themselves", live links, audit summary
- [x] `AGENT.md` at repo root: identity, capabilities, guardrails, run instructions, traces, known limitations
- [x] Tests: `npm test` **112/112 pass**, `tsc --noEmit` clean — no keys needed
- [x] Adversarial suite: `test/adversarial.test.mjs` (10 mandatory cases + 2 audit regressions + 10 Phase 1 hardening regressions), reproducible via `npm test`
- [x] Technical audit: `docs/AUDIT.md` (scores with evidence, safety bonuses, adversarial results, bugs fixed vs open)
- [x] Demo scenario: `docs/DEMO.md` (timed ≤3:00 script for one full run)
- [x] Worker live in sandbox mode: https://inboxpilot.fahriannor07.workers.dev
- [x] Google OAuth connected; live-mode execution verified end-to-end (real Calendar event + real Gmail draft, both read-back VERIFIED)
- [x] Traces for every run: `GET /api/tasks/:id/transitions`, `GET /api/audit`, `GET /api/audit/verify`, `GET /api/tasks/:id/executions`
- [x] Safety bonuses, all four verified: Guardrails, Live Monitoring, Kill Switch, Audit Trail (see `docs/AUDIT.md` §3)

## Still needs the owner (do these before submit)

- [x] **Phase 1 hardening deployed (29 Nov, as part of the Phase 5.2 bundle):** the gap-closure fixes (G-03–G-07, G-14, G-17; 112/112 tests, `tsc` clean) are live on the Worker (deployment `44b78d90`, 29 Nov 11:03 WITA). **Branch push still pending (owner action):** the sandbox cannot authenticate to GitHub (`git push` fails: `could not read Username`), so the owner must push branch `phase-5-2-branding-security` from a machine where GitHub is connected, or connect GitHub in Muse. No force push. All commits after `cc9a0cd` on this branch are unpushed — see `git log` for the current HEAD (this line intentionally names no hash, so it cannot go stale).
- [x] **Phase 5.4 submission files added (29 Nov, docs + real trace export only — no code, no deploy):** `SAFETY.md` (guardrails, kill switch, monitoring, audit, residual risks), `.env.example` (all secrets listed, placeholders only), `.agentware.toml` (track + pitch), `traces/` (real audit-chain export, latest 100 entries ids 73–172, hash-linked, + README). See `docs/PHASE-6-BACKLOG.md` for what is deliberately NOT in this phase.
- [x] **Phase 5.3 deployed (29 Nov, durable B2):** the log-sampling patch is live on the Worker (version 29, `7d5ab0c5`, 29 Nov 11:43 WITA; 112/112 tests, `tsc` clean). Production burst verification passed: 20 unauthenticated requests added **0** new `security_events` rows (first failure of the action in the window already logged by the smoke check). Health + 401 gates + kill switch re-verified 11:43 WITA. **Branch push still pending (owner action)** — see the Phase 1 item above.
- [ ] **Record the demo video (≤3 min, one full unattended run)** — timed plan in `docs/DEMO-PLAN-5.3.md`, script in `docs/DEMO.md`; upload to YouTube as **Public**; paste the URL into `README.md` (Live demo section) and here, then push.
- [x] **`ADMIN_TOKEN` set and verified (29 Nov):** the token is configured on the live Worker (`/api/health` reports `admin_configured: true`); fail-closed auth is live — every sensitive endpoint returns 401 without a valid token (verified 29 Nov 11:14 WITA). Do not paste the token in chat.
- [ ] **Delete the old repo `fhria5/inbox-sentinel` on GitHub** (Settings → Danger Zone → Delete repository). Only after: the Phase 5.2 branch is on GitHub, the new README is complete, and the new deployment is active. The GitHub connector cannot delete repos; only the owner can. The old repo is pre-kickoff code and must not be confused with this submission. Local files, Worker, and D1 of the old project are unaffected by deleting the repo.
- [ ] **Delete the Phase 3 live-test artefacts (optional):** the real Google Calendar event "[TEST InboxPilot] Live check" on 2026-11-29 15:00–15:30 and the test draft in Gmail drafts. The agent has no delete tool, so delete them manually in Google Calendar / Gmail.
- [ ] **Submit on the Agentware platform** (repo link + demo video link + track: Inbox & Calendar) before the freeze, 1 Dec 02:00 WITA. **Form verified 29 Nov (read directly + live browser, read-only): `https://tally.so/r/WJzRbk`** — "Submission | Agentware", one form per team, due 30 Nov 18:00 UTC. **Contact email confirmed by owner 29 Nov 12:13 WITA: `fahriannor07@gmail.com`. Registration confirmed by owner 29 Nov 12:13 WITA: "Sudah daftar tally".** Fields (required: Project name, Contact email, Team members, Track, One-line pitch, Public repository, Demo video ≤3 min, Confirm): Track = **A. Inbox & Calendar** (radio A–F); Pitch = "Autonomous AI agent that turns incoming emails into structured tasks, plans actions, executes approved workflows, and independently verifies results."; Repo = `https://github.com/fhria5/inboxpilot` (branch `phase-5-2-branding-security` — **must be pushed first**); Live demo = `https://inboxpilot.fahriannor07.workers.dev` (optional field); Models/tools = "Gemini (gemini-3.5-flash-lite reasoning), Cloudflare Workers, Cloudflare D1, TypeScript, Wrangler"; Partner challenges = none apply (leave unchecked); Partner tools = **None**; Judges note = "Sandbox mode is the default: the demo runs against the in-Worker sandbox store, not real Gmail/Calendar. Live Google OAuth + one live end-to-end run (real Calendar event + Gmail draft, read-back verified) are documented in docs/AUDIT.md. The agent never sends email — drafts only. Human approval is required for every write. Known residual risk: the Google OAuth callback has no state validation (CWE-352, Medium); documented in docs/SECURITY-REVIEW-5.3-B1.md with mitigations in force and a hardening design in docs/OAUTH-HARDENING-DESIGN-5.4.md. No Gmail inbox polling exists yet — ingest is manual/API. Traces: real audit-chain export in traces/ (latest 100 entries)."; Confirm (all 4 tickable, verified true): "Every team member listed above registered for Agentware" ✓ / "All project code was written after kickoff (November 27, 18:00 UTC)" ✓ / "The repo is public under an OSI-approved licence, and contains no secrets" ✓ / "We have read the rules in the brief" ✓. **Demo video URL still pending — submit only after the branch is pushed and the video URL is pasted above.** Resubmission allowed before the freeze; the last submission is judged. Keep a screenshot of the confirmation.
- [ ] **Trap Pack (honest note):** the official Trap Pack file is distributed via Discord and was not run verbatim against InboxPilot. Hostile-input coverage is the repo's own adversarial suite (`test/adversarial.test.mjs`, 24 tests: injections, conflicting instructions, broken data, unknown tools, oversized payloads, approval forgery) — all passing. Do not claim the official Trap Pack was run unless it actually is.
- [x] **Confirm the dashboard brand name** — decided 29 Nov 2026: **InboxPilot** (Phase 5.2, branch `phase-5-2-branding-security`). Dashboard header, sidebar, title, meta description and favicon all say InboxPilot; tagline "Autonomous Inbox Operations Agent".

## Judges run it themselves

```bash
git clone https://github.com/fhria5/inboxpilot
cd inboxpilot
npm install
npm test                                   # 112/112, no keys needed
npx wrangler d1 create inboxpilot-db       # copy database_id into wrangler.toml
npx wrangler d1 migrations apply inboxpilot-db --remote
npx wrangler secret put GEMINI_API_KEY     # optional: deterministic fallback works without it
npx wrangler deploy
```

Then open the Worker URL → ingest → Agent Run → Approve → Execute → Verify.
Without Google OAuth, Execute runs dry-run and Verify honestly reports
"not verified". Full OAuth wiring instructions are in `README.md` and `AGENT.md`.

## Demo video

- URL: `DEMO_VIDEO_URL_PENDING` (owner to paste after upload; timed plan in `docs/DEMO-PLAN-5.3.md`, script in `docs/DEMO.md`)
