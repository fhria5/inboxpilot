# InboxPilot — Demo Video Plan (Phase 5.3, 2:57, cap 3:00)

Source of truth: `docs/DEMO.md`, `docs/SUBMISSION.md`, `README.md`, `docs/SECURITY.md`.
Record against the **live Worker in sandbox mode only**: https://inboxpilot.fahriannor07.workers.dev.
One scenario only: the DEMO.md sample email. No invented scenario.

## Sample email (paste exactly, on camera)

- **From:** `lia@example.com`
- **Subject:** `Meeting: Project sync`
- **Body:** `Hi, can we meet tomorrow 15:00-16:00 to sync on the project? Please confirm.`

Date note: recording on 29 Nov 2026 ⇒ "tomorrow" = **30 Nov**; 15:00–16:00 is free in the seeded sandbox calendar on both 30 Nov and 1 Dec (seeded events are 09:00 and 12:00 on 29 Nov). If recording slips a day, "tomorrow" resolves to 1 Dec — also free. If the dashboard shows a conflict at execute time, pick another hour (e.g. 16:00–17:00) and re-ingest — do not edit the video to hide it.

## Timed scene-by-scene script (total 2:57)

### Scene 1 — Product intro + dashboard | 0:00–0:17
**On-screen:** Dashboard Overview, desktop width. Slow pan across the 6 metric cards, kill-switch panel (NONAKTIF), topbar showing System healthy + mode **sandbox**. On-screen label: "SANDBOX MODE — simulated calendar & drafts, no real Google writes."
**Narration:** "InboxPilot is an autonomous email agent running on Cloudflare Workers. It reads email, plans, and executes calendar and draft actions — drafts only, it never sends email — with every step verified. This demo runs in sandbox mode: the calendar and drafts you see are simulated, not real Google data."
**Elements:** (1) product intro, (2) dashboard, (14) reliability monitoring.

### Scene 2 — Ingest | 0:17–0:46
**On-screen:** Operator Console → paste the sample email exactly → click Ingest. New task appears with status `received` (id starts with `task_`). Point at it.
**Narration:** "A meeting request arrives from Lia. Ingest is idempotent — pasting the same email twice creates one task, not two. The email is treated as untrusted data: it can never change the agent's instructions."
**Elements:** (3) agent workflow begins, (2) dashboard.

### Scene 3 — Agent Run: classify, extract, plan, policy | 0:46–1:16
**On-screen:** Click **Agent Run** on the new task. Watch the 10-stage pipeline advance: EMAIL INGESTION → CLASSIFICATION → TASK EXTRACTION → CONTEXT RETRIEVAL → AUTONOMOUS PLANNING → POLICY CHECK → … → READY. Pause on classification (`meeting_request`), extracted fields (tomorrow 30 Nov, 15:00–16:00, 60 min), and the plan's three tools: check conflicts, create the event, draft a reply.
**Narration:** "The agent classifies this as a meeting request, extracts tomorrow, 3 to 4 PM, and plans three tools: check for conflicts, create the event, and draft a reply. A deterministic policy engine evaluates every step before it runs — reads are allowed, writes need a human."
**Elements:** (3) agent workflow, (4) classification, (5) structured extraction, (6) planning, (7) policy evaluation.

### Scene 4 — Approval flow | 1:16–1:35
**On-screen:** Click **Approve**. Show the approval card: bound to this exact plan (payload hash), 24-hour expiry, one-time use.
**Narration:** "Writes need one human approval — bound to this exact plan, expiring in 24 hours, usable once. Email content can never approve itself; approval is a separate human action."
**Elements:** (8) approval flow, (7) policy evaluation.

### Scene 5 — Execute + execution trace | 1:35–2:15
**On-screen:** Click **Execute**. Trace runs in order: (1) conflict check passes, (2) sandbox calendar event created, (3) sandbox reply draft prepared. Point at the three **VERIFIED** badges and the task status turning `verified`.
**Narration:** "Three steps run in order. The conflict check passes, the event is created in the sandbox calendar, the draft is prepared — and each one is verified by reading it back. Only a matching read-back counts as completed. Again: this is the sandbox store, not your real calendar."
**Elements:** (9) execution trace, (10) independent verification.

### Scene 6 — Verify + audit trail + reliability | 2:15–2:39
**On-screen:** Task detail → Execution Trace; then Audit Log view; click audit-verify and show the result (`verified`, checked count, legacy rows counted — never silently marked verified). Glance at the Reliability/metrics card.
**Narration:** "Every transition and action is in the tamper-evident audit chain — each entry hash-linked to the previous one. Verification reports exactly what was checked, and older legacy rows are counted, never silently marked verified. Retries are bounded, and duplicate runs reconcile instead of double-booking."
**Elements:** (10) independent verification, (12) audit trail, (14) reliability monitoring.

### Scene 7 — Safety close: kill switch + security | 2:39–2:57
**On-screen:** Kill Switch panel — both scopes (account, execution) NONAKTIF. Then Security view — injection events / quarantine list. End on Overview.
**Narration:** "Two kill switches guard every run — one stops new tasks, one blocks new side effects, even mid-run. Injected instructions in email are quarantined, and unknown tools are denied by default. That is the whole loop — ingest to verified in under three minutes, in sandbox."
**Elements:** (11) security controls, (13) kill switch.
**Stop recording at 2:57** (3-second buffer under the 3:00 cap).

Element coverage: all 14 covered (1: S1 · 2: S1–2 · 3: S2–3 · 4: S3 · 5: S3 · 6: S3 · 7: S3–4 · 8: S4 · 9: S5 · 10: S5–6 · 11: S7 · 12: S6 · 13: S1, S7 · 14: S1, S6).

## Operator actions checklist

### Before recording (setup, ~2 min — NOT on camera)
- [ ] Open https://inboxpilot.fahriannor07.workers.dev on desktop-width browser; start 1080p screen recording only after setup is done.
- [ ] Enter **ADMIN_TOKEN** in the header token field and press Enter. Confirm topbar shows **System healthy**, **Kill switch: NONAKTIF**, mode **sandbox**. (Token is memory-only; never type it while recording.)
- [ ] Open the Tasks view; note the latest task id so the new run is easy to spot.
- [ ] Have the sample email text ready to paste. **Do not pre-ingest it** — ingest must happen on camera.
- [ ] Confirm the sandbox slot is free: 15:00–16:00 on the "tomorrow" date (30 Nov if recording 29 Nov; 1 Dec if recording 30 Nov).
- [ ] Silence notifications; close unrelated tabs. Narrate in English, one sentence per beat.

### During recording (one continuous take — no cuts inside the run)
- [ ] Paste sample email → **Ingest** (Scene 2).
- [ ] Click **Agent Run** on the new task (Scene 3).
- [ ] Click **Approve** (Scene 4).
- [ ] Click **Execute** (Scene 5).
- [ ] Open task detail → Execution Trace; open Audit Log → click audit-verify (Scene 6).
- [ ] Show Kill Switch panel, then Security view (Scene 7).
- [ ] Stop recording at ~2:57.

### After recording (owner only)
- [ ] Upload to YouTube as **Public** (Agentware requires a public demo link).
- [ ] Paste the URL into `README.md` (Live demo section) and `docs/SUBMISSION.md` (Demo video section), then push.
- [ ] Do not edit the video to hide a failure — a blocked/conflicting step shown honestly is the conflict guard working.

## If something goes wrong on camera (do not hide it)
- **Slot conflict at execute:** the run correctly reports `partial` with the create step `blocked`. Say on camera: "The agent refused to double-book." Re-ingest with a different hour (e.g. 16:00–17:00) and continue; or keep the honest partial result in the video.
- **Agent Run returns NEEDS_CLARIFICATION:** the email text was pasted wrong. Re-ingest with the exact sample text.
- **Dashboard shows an old task on top:** use task search/filter to open the new one; the new task id starts with `task_`.
- **Any 401 during the run:** the token session was lost — stop, re-enter the token off camera, and restart the take. Do not type the token on camera.

## Honesty notes for the submission (do not claim in the video)
- The demo proves the **sandbox** loop end-to-end; it does not prove live Gmail/Calendar integration. Live OAuth and one live end-to-end run (real Calendar event + real Gmail draft, both read-back verified) happened separately in Phase 3 and are documented in `docs/AUDIT.md` — the video must not imply the on-screen event/draft are real Google objects.
- No Gmail inbox polling exists (ingest is manual/API) — do not claim the agent "watches the inbox" in the narration.
- Human approval is required for every write by design — the video shows it as a feature, not a limitation.
- Tests cited on screen or in the description must be the real numbers: `npm test` **106/106 pass**, `tsc --noEmit` clean.
