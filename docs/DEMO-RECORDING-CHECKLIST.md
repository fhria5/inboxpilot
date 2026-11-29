# InboxPilot — Demo Recording Checklist (final, shoot-day)

Source: `docs/DEMO-PLAN-5.3.md` (timed 2:57 plan) + `docs/DEMO.md`
(script). Read this file top to bottom on the day; everything else is
reference.

## Before recording (setup, ~2 min — NOT on camera)

- [ ] Desktop-width browser, 1080p screen recording. Close unrelated
      tabs. Silence notifications.
- [ ] Open https://inboxpilot.fahriannor07.workers.dev
- [ ] Enter ADMIN_TOKEN in the header token field, press Enter. Confirm:
      topbar shows **System healthy**, **Kill switch: NONAKTIF**, mode
      **sandbox**. (Token is memory-only; NEVER type it while recording.)
- [ ] Open the Tasks view; note the latest task id so the new run is
      easy to spot.
- [ ] Have the sample email ready to paste. **Do not pre-ingest it.**
- [ ] Confirm the slot is free: 15:00–16:00 on "tomorrow" (30 Nov if
      recording 29 Nov; 1 Dec if recording 30 Nov).
- [ ] Narrate in English, one sentence per beat.

## Sample email (paste exactly)

- From: `lia@example.com`
- Subject: `Meeting: Project sync`
- Body: `Hi, can we meet tomorrow 15:00-16:00 to sync on the project? Please confirm.`

## The take (one continuous take, 2:57 — no cuts inside the run)

| Time | Do on screen | Say (narration) |
|---|---|---|
| 0:00–0:17 | Overview: pan the 6 metric cards, kill-switch panel (NONAKTIF), topbar (System healthy, mode **sandbox**). On-screen label: "SANDBOX MODE — simulated calendar & drafts, no real Google writes." | "InboxPilot is an autonomous email agent running on Cloudflare Workers. It reads email, plans, and executes calendar and draft actions — drafts only, it never sends email — with every step verified. This demo runs in sandbox mode: the calendar and drafts you see are simulated, not real Google data." |
| 0:17–0:46 | Operator Console → paste the sample email exactly → **Ingest**. Point at the new task (`received`, id starts with `task_`). | "A meeting request arrives from Lia. Ingest is idempotent — pasting the same email twice creates one task, not two. The email is treated as untrusted data: it can never change the agent's instructions." |
| 0:46–1:16 | Click **Agent Run**. Watch the 10-stage pipeline to READY. Pause on classification (`meeting_request`), extracted fields (tomorrow 30 Nov, 15:00–16:00, 60 min), the plan's three tools. | "The agent classifies this as a meeting request, extracts tomorrow, 3 to 4 PM, and plans three tools: check for conflicts, create the event, and draft a reply. A deterministic policy engine evaluates every step before it runs — reads are allowed, writes need a human." |
| 1:16–1:35 | Click **Approve**. Show the approval card (bound to this exact plan, 24-hour expiry, one-time use). | "Writes need one human approval — bound to this exact plan, expiring in 24 hours, usable once. Email content can never approve itself; approval is a separate human action." |
| 1:35–2:15 | Click **Execute**. Trace in order: conflict check passes → sandbox event created → sandbox draft prepared. Point at the three **VERIFIED** badges and status turning `verified`. | "Three steps run in order. The conflict check passes, the event is created in the sandbox calendar, the draft is prepared — and each one is verified by reading it back. Only a matching read-back counts as completed. Again: this is the sandbox store, not your real calendar." |
| 2:15–2:39 | Task detail → Execution Trace; Audit Log → click audit-verify (show `verified`, checked count, legacy rows counted). Glance at the Reliability/metrics card. | "Every transition and action is in the tamper-evident audit chain — each entry hash-linked to the previous one. Verification reports exactly what was checked, and older legacy rows are counted, never silently marked verified. Retries are bounded, and duplicate runs reconcile instead of double-booking." |
| 2:39–2:57 | Kill Switch panel (both scopes NONAKTIF). Security view (injection events / quarantine). End on Overview. **Stop recording at 2:57.** | "Two kill switches guard every run — one stops new tasks, one blocks new side effects, even mid-run. Injected instructions in email are quarantined, and unknown tools are denied by default. That is the whole loop — ingest to verified in under three minutes, in sandbox." |

## Element coverage (all 14 required)

1. Introduction — Scene 1 · 2. Operations Center — Scenes 1–2 ·
3. Email classification — Scene 3 · 4. Structured task extraction —
Scene 3 · 5. Agent planning — Scene 3 · 6. Policy evaluation —
Scenes 3–4 · 7. Approval flow — Scene 4 · 8. Tool execution —
Scene 5 · 9. Independent verification — Scenes 5–6 · 10. Execution
trace — Scene 5 · 11. Audit trail — Scene 6 · 12. Security controls —
Scene 7 · 13. Kill switch — Scenes 1, 7 · 14. Reliability monitoring —
Scenes 1, 6.

## If something goes wrong on camera (do not hide it)

- **Slot conflict at execute:** the run correctly reports `partial`
  with the create step `blocked`. Say: "The agent refused to
  double-book." Re-ingest with another hour (e.g. 16:00–17:00) and
  continue; or keep the honest partial result in the video.
- **Agent Run returns NEEDS_CLARIFICATION:** the email text was pasted
  wrong. Re-ingest with the exact sample text.
- **Dashboard shows an old task on top:** use task search/filter; the
  new task id starts with `task_`.
- **Any 401 during the run:** the token session was lost — stop,
  re-enter the token off camera, restart the take. Do not type the
  token on camera.

## Honesty rules (do not break these)

- Never show ADMIN_TOKEN, a Gemini API key, or personal email data.
- Never call sandbox data live. The demo proves the sandbox loop;
  live OAuth + one live E2E run happened separately in Phase 3
  (`docs/AUDIT.md`) — the video must not imply the on-screen
  event/draft are real Google objects.
- No Gmail inbox polling exists (ingest is manual/API) — do not claim
  the agent "watches the inbox".
- Human approval is required for every write by design — show it as a
  feature, not a limitation.
- Tests cited on screen or in the description must be the real numbers:
  `npm test` **142/142 pass**, `tsc --noEmit` clean.

## After recording (owner only)

- [ ] Upload to YouTube as **Public**.
- [ ] Paste the URL into `README.md` (Live demo section) and
      `docs/SUBMISSION.md` (Demo video section), replacing
      `DEMO_VIDEO_URL_PENDING`, then push.
- [ ] Do not edit the video to hide a failure.
