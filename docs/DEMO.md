# InboxPilot — 3-Minute Demo Scenario

One full run, filmed in a single take, no cuts inside the run.
Record against the **live Worker in sandbox mode** — no real Google
writes happen, so nothing can leak or double-book:
https://inboxpilot.fahriannor07.workers.dev

## Before recording (2 min setup)

1. Open the dashboard. Enter the **ADMIN_TOKEN** in the header field and
   press Enter (Phase 5.2: the dashboard requires a token; without it all
   data calls return 401). Confirm the topbar shows **System healthy**,
   **Kill switch: NONAKTIF**, and mode **sandbox**.
2. Check the Tasks view: note the latest task so the new run is easy to spot.
3. Have the sample email ready to paste (below). Do **not** pre-ingest it —
   the ingest must happen on camera.
4. Screen-record at 1080p, dashboard at desktop width. Narrate in English
   (one sentence per beat, see the script).

## Sample email (paste exactly)

- **From:** `lia@example.com`
- **Subject:** `Meeting: Project sync`
- **Body:** `Hi, can we meet tomorrow 15:00-16:00 to sync on the project? Please confirm.`

Why this slot: 15:00–16:00 is free in the sandbox calendar on both
30 Nov and 1 Dec (the seeded events are 09:00 and 12:00 on 29 Nov).
If the dashboard shows a conflict at execute time, pick another hour
(e.g. 16:00–17:00) and re-ingest — do not edit the video to hide it.

## Timed script (total ≤ 3:00)

| Time | Do | Say / show |
|---|---|---|
| 0:00–0:20 | **Intro.** Dashboard overview: 6 metric cards, kill-switch panel, audit card. | "InboxPilot is an autonomous email agent on Cloudflare Workers. It reads email, plans, and executes calendar and Gmail actions — drafts only, never sends — with every step verified." |
| 0:20–0:50 | **Ingest.** Operator Console → paste the sample email → Ingest. Task appears as `received`. | "A meeting request arrives. Ingest is idempotent — the same email twice creates one task." |
| 0:50–1:20 | **Agent Run.** Click Agent Run on the new task. | "The agent classifies it as a meeting request, extracts tomorrow 15:00 to 16:00, and plans three tools: check conflicts, create the event, draft a reply. Watch the pipeline — every stage reflects real backend state." Point at the 10-stage pipeline reaching READY and the plan's three tools. |
| 1:20–1:40 | **Approve.** Click Approve on the task. | "Writes need one human approval — bound to this exact plan, expiring in 24 hours, one-time use. Email content can never approve itself." |
| 1:40–2:20 | **Execute.** Click Execute. Watch the trace. | "Three steps run in order. Conflict check passes, the event is created, the draft is prepared — and each one is verified by reading it back. Only a matching read-back counts as completed." Point at the three VERIFIED badges and the task status turning `verified`. |
| 2:20–2:45 | **Verify + audit.** Open the task detail → Execution Trace, then the Audit Log view; click the audit-verify control. | "Every transition and action is in the tamper-evident audit chain. Verification reports checked versus legacy rows — legacy is never silently marked verified." |
| 2:45–3:00 | **Safety close.** Kill Switch panel (both scopes, NONAKTIF) + Security view (injection events). | "Two kill switches, injection quarantine, and a default-deny policy engine guard every run. That is the whole loop — ingest to verified in under three minutes." Stop recording. |

## What each judging dimension sees

- **Autonomy (30%):** 0:50–2:20 — classify → extract → plan → conflict-check → execute → verify, multi-step, in order, no hand-holding between steps.
- **Usefulness (25%):** 1:40–2:20 — a real calendar event + a real reply draft from one email; conflict detection prevents double-booking.
- **Reliability (20%):** 2:20–2:45 — independent verification, audit chain, idempotent ingest; mention the bounded retries in narration if time allows.
- **Engineering (15%):** 0:00–0:20 — the dashboard, the pipeline states, the trace; the repo + `npm test` 142/142 are linked in the submission.
- **Demo (10%):** the whole take — one continuous run, real data, no faked metrics.

## If something goes wrong on camera

- **Slot conflict at execute:** the run correctly reports `partial` with
  the create step `blocked`. Say so on camera ("the agent refused to
  double-book") and re-ingest with a different hour. Do not hide it —
  it is the conflict guard working.
- **Agent Run returns NEEDS_CLARIFICATION:** the email text was pasted
  wrong. Re-ingest with the exact sample text.
- **Dashboard shows an old task on top:** use the task search/filter to
  open the new one; the new task id starts with `task_`.

## After recording

- Upload to YouTube as **Public** (Agentware requires a public demo link).
- Add the URL to `README.md` (Live demo section) and to
  `docs/SUBMISSION.md`, then push.
