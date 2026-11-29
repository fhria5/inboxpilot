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
- [x] Tests: `npm test` **106/106 pass**, `tsc --noEmit` clean — no keys needed
- [x] Adversarial suite: `test/adversarial.test.mjs` (10 mandatory cases + 2 audit regressions + 10 Phase 1 hardening regressions), reproducible via `npm test`
- [x] Technical audit: `docs/AUDIT.md` (scores with evidence, safety bonuses, adversarial results, bugs fixed vs open)
- [x] Demo scenario: `docs/DEMO.md` (timed ≤3:00 script for one full run)
- [x] Worker live in sandbox mode: https://inboxpilot.fahriannor07.workers.dev
- [x] Google OAuth connected; live-mode execution verified end-to-end (real Calendar event + real Gmail draft, both read-back VERIFIED)
- [x] Traces for every run: `GET /api/tasks/:id/transitions`, `GET /api/audit`, `GET /api/audit/verify`, `GET /api/tasks/:id/executions`
- [x] Safety bonuses, all four verified: Guardrails, Live Monitoring, Kill Switch, Audit Trail (see `docs/AUDIT.md` §3)

## Still needs the owner (do these before submit)

- [ ] **Approve Phase 1 hardening deploy + push (28 Nov, local only so far):** the gap-closure fixes (G-03–G-07, G-14, G-17; 106/106 tests, `tsc` clean) are implemented and verified locally but NOT deployed to the Worker and NOT pushed to GitHub yet. The live Worker still runs the pre-Phase-1 code (commit `4bacea5e`). Approve to deploy (sandbox) + push, or keep as-is.
- [ ] **Record the demo video (≤3 min, one full unattended run)** — script in `docs/DEMO.md`; upload to YouTube as **Public**; paste the URL into `README.md` (Live demo section) and here, then push.
- [ ] **Set `ADMIN_TOKEN`** (reminder scheduled 29 Nov 09:00 WITA): `wrangler secret put ADMIN_TOKEN` in the project dir (or Cloudflare dashboard → Workers → inboxpilot → Settings → Variables → Add secret), then redeploy. Without it, admin endpoints in sandbox are allowed-but-flagged; in live they are refused. Do not paste the token in chat.
- [ ] **Delete the old repo `fhria5/inbox-sentinel` on GitHub** (Settings → Danger Zone → Delete repository). The GitHub connector cannot delete repos; only the owner can. The old repo is pre-kickoff code and must not be confused with this submission. Local files, Worker, and D1 of the old project are unaffected by deleting the repo.
- [ ] **Delete the Phase 3 live-test artefacts (optional):** the real Google Calendar event "[TEST InboxPilot] Live check" on 2026-11-29 15:00–15:30 and the test draft in Gmail drafts. The agent has no delete tool, so delete them manually in Google Calendar / Gmail.
- [ ] **Submit on the Agentware platform** (repo link + demo video link + track: Inbox & Calendar) before the freeze, 1 Dec 02:00 WITA.
- [x] **Confirm the dashboard brand name** — decided 29 Nov 2026: **InboxPilot** (Phase 5.2, branch `phase-5-2-branding-security`). Dashboard header, sidebar, title, meta description and favicon all say InboxPilot; tagline "Autonomous Inbox Operations Agent".

## Judges run it themselves

```bash
git clone https://github.com/fhria5/inboxpilot
cd inboxpilot
npm install
npm test                                   # 106/106, no keys needed
npx wrangler d1 create inboxpilot-db       # copy database_id into wrangler.toml
npx wrangler d1 migrations apply inboxpilot-db --remote
npx wrangler secret put GEMINI_API_KEY     # optional: deterministic fallback works without it
npx wrangler deploy
```

Then open the Worker URL → ingest → Agent Run → Approve → Execute → Verify.
Without Google OAuth, Execute runs dry-run and Verify honestly reports
"not verified". Full OAuth wiring instructions are in `README.md` and `AGENT.md`.

## Demo video

- URL: _(owner to paste after upload)_
