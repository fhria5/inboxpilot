# Review: Feature 6.1 Action Risk Preview (ChatGPT prompt)

Reviewed by Muse, 29 Nov 2026 ~13:30 WITA, against the real codebase
(`src/lib/agent/planner.ts`, `src/index.ts` approval/execution routes,
`public/index.html` ApprovalCard, `scripts/gh_push_branch.py`,
`docs/SECURITY-REVIEW-5.3-B1.md`).

**Verdict: SOUND — implementable as specified, with 3 decisions below.
Do NOT implement before the operator says so, and do NOT merge into
the submission branch before the submission is complete. The prompt
itself agrees on both points (isolated branch first; merge only after
all checks pass; no production deploy).**

## What the prompt gets right

- The feature is genuinely small and isolated: a read-only dashboard
  panel computed from data that already exists. No D1 migration, no new
  scope, no new secret, no email sending — all feasible as specified.
- The data to power the preview exists today: `plan_json`
  (`required_tools`, `summary`, `clarification_needed`) +
  `extraction_json` (date, time, duration, summary) are already
  returned by the task API, and the dashboard already parses
  `plan.required_tools` (ApprovalCard, `public/index.html` ~lines
  931, 1134). "Exact planned changes" can be derived from extraction +
  tools without any new storage.
- The constraints protect the right things: payload-hash validation,
  single-use approvals, kill switches, independent verification, and
  sandbox/live defaults are all untouched by a read-only preview.
- "Never invent risk assessments / attendee lists / conflicts" is the
  correct rule for this product — the preview must show `Unknown`
  where data is absent, not fill gaps with plausible text.
- The git discipline is right for this repo: isolated branch first,
  never overwrite the submission branch, use `scripts/gh_push_branch.py`.

## Corrections / gaps found by checking the real code

### 1. (Design decision) Conflict data does not exist pre-execution
The prompt requires "Potential conflicts or risks" and a test for
"Conflicting calendar information". Today the conflict check
(`calendar.check_conflict`) runs only as step 1 of execution
(`executeApprovedPlan`) — there is no standalone read-only endpoint
for it. The implementation plan must pick one:
- **(a) Recommended:** a new read-only preview endpoint that runs
  only `check_conflict` through the existing adapters (sandbox: seeded
  events; live: real calendar, read-only, no writes). No new tool, no
  new scope, no approval created. This is the only way the preview can
  show a real conflict.
- **(b)** Show `Unknown — conflict check runs at execution` until the
  execution step. Honest, but the "conflicting calendar" test then has
  nothing to test except the Unknown fallback.
Decide before coding. (a) is a small new GET endpoint; it does not
violate any constraint in the prompt.

### 2. (Honest scope note) HIGH risk is unreachable from the real toolset
Only three tools exist: `calendar.check_conflict` (read-only → LOW),
`calendar.create_event` (creates an external resource → MEDIUM),
`gmail.create_draft` (creates a draft — an external resource → MEDIUM
by the prompt's own rule, even though it is never sent). There is no
delete/modify tool, so HIGH (destructive / irreversible) can never be
produced by the planner. The classifier must still exist and must treat
an UNKNOWN tool name as HIGH (fail-closed) — and the "destructive
action" test will have to feed a synthetic plan, since no real plan can
produce one. Say this plainly in the implementation doc so the HIGH
tier is understood as a guard rail, not a tier users will see.

### 3. (Workflow gap) The push script cannot push a feature branch as-is
`scripts/gh_push_branch.py` is hardcoded to branch
`phase-5-2-branding-security` (its docstring says so; no `--branch`
flag), and its first-push mode parents new commits on the remote
`main` head (`cc9a0cd`) — not on the submission branch. An isolated
feature branch needs a script change (parameterize branch + base ref)
or a variant script, tested with `--dry-run` first. Do not improvise a
`git push` around it — the sandbox has no git credentials by design.

## Open questions (not claims)

- **Which branch do the judges see?** The submission branch is
  `phase-5-2-branding-security`; `main` is at `cc9a0cd` (pre-5.2). The
  default branch could not be verified at review time (unauthenticated
  GitHub API rate limit exhausted; resets ~13:37 WITA 29 Nov). Verify
  before the form is submitted — if the default branch is `main`, the
  judged code would miss Phases 5.2–6.0. This affects 6.1 too: a
  feature branch is invisible to judges unless merged into whichever
  branch they clone.
- **Demo timing.** The demo video is not yet recorded. If 6.1 lands in
  the submission branch before recording, the demo can show the preview
  panel (a genuine transparency plus for the Reliability/Autonomy
  scores). If it lands after, it is not in the demo — the prompt's
  acceptance criterion "safe to include in the demo" should be answered
  against the recording date, not in the abstract.

## Recommendation

Review now, implement on an isolated branch only on the operator's
"gas", local-only (no production deploy — the prompt agrees), with the
conflict decision (§1) settled first. Merge into the submission branch
is a separate decision after the submission is complete (demo + form),
because the merge changes the code the judges clone and the demo shows.
