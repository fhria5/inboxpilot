# FEATURE 6.1 REPORT — Action Risk Preview

**Date:** 29 Nov 2026 ~13:45 WITA
**Branch:** `feature/6.1-action-risk-preview` (isolated; NOT merged into the submission branch)
**Authorization:** operator "Gas" 29 Nov 2026 13:29 WITA — implementation on an isolated branch only. Merge into the submission branch and any production deploy are separate decisions.
**Source prompt:** `docs/FEATURE-6.1-ACTION-RISK-PREVIEW-PROMPT.md` (ChatGPT)
**Review:** `docs/FEATURE-6.1-ACTION-RISK-PREVIEW-REVIEW.md` (Muse, 3 notes — all resolved below)

## 1. Files changed

| File | Change |
|---|---|
| `src/lib/security/risk.ts` (new, ~11 KB) | Deterministic classifier + preview builder. Pure functions only: no D1, no fetch, no execution. |
| `src/index.ts` | New read-only endpoint `GET /api/tasks/:id/risk-preview` (operator-gated). |
| `public/index.html` | Risk Preview panel in the task-detail dialog, before the Approval section; `renderRiskPreview` + `riskPill`. |
| `src/dashboard.ts` | Regenerated via `scripts/embed-dashboard.py` (source of truth is `public/index.html`). |
| `test/risk-preview.test.mjs` (new) | 15 tests. |
| `package.json` | Test script now includes `test/risk-preview.test.mjs`. |
| `README.md` | Feature 6.1 section (§3, after the B1 section). |
| `docs/SECURITY.md` | Authorization-matrix row for the preview endpoint. |
| `docs/AUDIT.md` | Feature 6.1 entry. |
| `scripts/gh_push_branch.py` | Parameterized: `--branch`, `--base-ref`, `--base-local`, `--base-remote`; per-branch state file. Defaults preserve the submission-branch behaviour exactly. |

No D1 migration. No new external API. No new OAuth scopes. No new secrets. No changes to approval payload-hash validation, single-use approvals, kill switches, independent verification, or sandbox/live defaults. No production deployment.

## 2. UI behaviour

In the task-detail dialog, a **Pratinjau Risiko** section now renders between *Jejak Eksekusi* and *Approval* — i.e. before the Approve/Reject buttons:

- **Overall risk** pill (LOW green / MEDIUM amber / HIGH red / UNKNOWN grey) + one-line reason.
- **Per action:** label, target, exact planned change, risk pill, reversibility + note. Actions come from the same materialization the executor uses (`materializeStructuredPlan` / `normalizeLegacyPlan`), so the preview cannot drift from execution.
- **Calendar conflicts:** red callout listing overlapping events (title + time) when found; green when none; amber "belum dinilai" with the reason when the check could not run.
- **Will-NOT-do list:** no email sending, no deletes/modifies, no acting on email instructions, no run without approval.
- **Approval guarantees:** required, payload-bound, single-use, 24 h expiry, with the note that a changed plan invalidates the approval.
- **Facts vs rules:** a footer line states that actions/targets/conflicts are facts from stored data, while risk levels and reversibility are deterministic rule classifications — never presented as verified fact.
- **Safe fallback:** if the preview endpoint fails, the panel renders "Pratinjau risiko tidak tersedia" and the dialog still works; the Approve flow is never blocked by the preview.
- Mobile: the panel reuses only the existing responsive classes (`callout`, `pill`, `trace`) — no new CSS, no layout change.

## 3. Risk classification rules

Deterministic, from the registry's permission levels. No AI reasoning, no invented values — missing data is `Unknown` / `Not assessed`.

| Tool | Risk | Reversibility |
|---|---|---|
| `calendar.check_conflict` | LOW (read-only) | Not applicable |
| `calendar.create_event` | MEDIUM (creates an external resource) | Manual — operator deletes it in Google Calendar; InboxPilot has no delete tool |
| `gmail.create_draft` | MEDIUM (creates an external resource) | Manual — draft can be deleted in Gmail; never sent automatically |
| Any unrecognized tool | HIGH (fail-closed) | Unknown |

Overall risk = max of the actions (LOW < MEDIUM < HIGH); no actions → LOW ("nothing will be created, changed, or sent"); any unassessable action → UNKNOWN. **HIGH is unreachable from the real 3-tool set** — there is no delete/modify tool. It exists only as a guard rail for unknown tools, and the destructive test feeds a synthetic plan to prove it.

**Review note §1 (conflict data) — resolved as recommended (a):** a read-only conflict check. The endpoint runs only `calendar.listEvents` through the existing adapters (sandbox: seeded events; live: real calendar, GET only). A dry-run failure (live mode, no Google token) or an upstream failure degrades to `not_assessed` with a fixed reason — never a 500, never invented conflicts.

**Review note §2 (HIGH unreachable) — documented** in §3 above and in the code comments.

**Review note §3 (push script) — resolved:** `scripts/gh_push_branch.py` now accepts `--branch` / `--base-ref` / `--base-local` / `--base-remote` and writes per-branch state (`.push-state-<branch>.json`; the submission branch keeps `.push-state.json`). Defaults are unchanged, so existing submission-branch pushes behave identically.

## 4. Tests added and results

15 new tests in `test/risk-preview.test.mjs`:

1. Classifier: LOW / MEDIUM / MEDIUM / unknown→HIGH.
2. Overall risk: empty LOW, max wins, unknown action → UNKNOWN.
3. `eventsOverlap`: overlap true, adjacent/disjoint false.
4. Endpoint, no conflict: READY meeting plan → MEDIUM, 3 actions (LOW/MEDIUM/MEDIUM), all verified, conflicts checked + empty, will-not-do + approval guarantees present, no token in the response.
5. Endpoint, conflicting calendar information: a dynamically seeded overlapping event is listed with title + times.
6. Missing plan: task with no plan → UNKNOWN, empty actions, conflicts not assessed.
7. Clarification plan (no date/time): no actions, LOW, conflicts skipped.
8. Builder: a planned tool dropped for missing data is shown as UNKNOWN, not silently omitted.
9. Destructive classification: synthetic legacy plan with `calendar.delete_event` → HIGH action, HIGH overall.
10. No accidental execution: full DB snapshot (tasks, events, drafts, approvals, executions, audit) identical before/after preview; task row unchanged.
11. Approval payload integrity: payload hash identical before/after preview; approval stays `approved`.
12. Auth: 401 without a token.
13. 404 for an unknown task id.
14. Dashboard: panel mount point + heading + renderer present in the served HTML, and the preview section sits before the Approval section.
15. Dashboard: the panel reuses only existing responsive classes; no injected CSS.

**Full suite: 157/157 pass** (142 existing + 15 new), 0 fail.

Two test bugs found and fixed during the run (both in the tests, not the product): the conflict test first used a fixed date that the extractor's "tomorrow" had already passed (fixed by seeding the overlapping event from the extracted window), and the CSS test sliced the wrong function boundary (fixed to slice the whole Feature 6.1 block).

## 5. TypeScript result

`npx tsc --noEmit` — clean. Two import-path errors found and fixed during the build (`../types.ts` → `../../types.ts` in `risk.ts`; the schemas import stays `../agent/schemas.ts`).

## 6. Security review

- The endpoint is operator-gated (`adminGate`, action `risk-preview`); unauthenticated calls get 401 (test 12). The audit sampling for auth failures applies unchanged.
- The endpoint performs **zero D1 writes** (test 10) and creates no approvals (test 11): it cannot change task state, approval state, or any stored data.
- It executes nothing: the only external call is the read-only `calendar.listEvents` through the existing adapters. In live mode without a token it fails closed to `not_assessed` (dry-run error caught, fixed reason, no stack or token in the response).
- Email content is never trusted: the preview shows only the stored plan/extraction; the will-NOT-do list states explicitly that email instructions are not acted on. No AI-generated reasoning is presented as fact — risk levels are fixed rules, labelled as such in the UI.
- No secrets in the response (test 4 asserts the admin token never appears in the payload).
- No change to the approval path: payload hash, single-use consumption, 24 h expiry, kill switches, and independent verification are untouched (test 11 proves the hash is unchanged).

## 7. Git commit and push status

- Local branch: `feature/6.1-action-risk-preview` (forked from submission-branch HEAD `2a834fb`).
- Local commits: `5a36ac5` (feature implementation + docs), `d0b801c` (push-script arg-parse fix), plus this report update.
- Remote push: `scripts/gh_push_branch.py --branch feature/6.1-action-risk-preview --base-ref phase-5-2-branding-security --base-local 2a834fb... --base-remote 535d8e8f...` → **PUSH: PASS**. Remote branch head `1ac4e1d5`, all 5 verify files MATCH (README, SUBMISSION, PHASE_5_6_REPORT, wrangler.toml, dashboard.ts). State in `.push-state-feature-6.1-action-risk-preview.json`.
- The submission branch is untouched: no commit, no merge, no push to `phase-5-2-branding-security` in this work.
- **Open question resolved during this work:** the repo's default branch is `main` (verified via the GitHub API read check), and `main` is still at `cc9a0cd` (pre-5.2). If the judges clone the default branch, they see code without Phases 5.2–6.0 and without 6.1. Before the submission, the operator must either merge the submission branch into `main` or change the default branch — that decision is outside this feature's scope.

## 8. Safe to include in the hackathon demo?

**Yes, with one condition.** The feature is read-only, isolated on its own branch, and does not change the submission branch, the demo plan, or any submission claim. It can be shown in the demo only if it is merged into the submission branch **before the demo is recorded** — otherwise the recorded demo (and the code the judges clone) will not contain it. The merge itself is a separate decision for after the submission is complete (demo + form), because it changes the judged code. Until then, the demo stays exactly as planned on the submission branch.
