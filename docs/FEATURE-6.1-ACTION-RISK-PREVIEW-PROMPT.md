# INBOXPILOT — FEATURE 6.1: ACTION RISK PREVIEW

## Mission

Implement Action Risk Preview as a small, isolated feature that makes InboxPilot more transparent and differentiated during the Agentware hackathon.

## Product objective

Before a user approves an agent action, show a deterministic explanation of:

- What the agent intends to do.
- Why the action is proposed.
- What potential risks or conflicts exist.
- Whether the action is reversible.
- What the agent will explicitly NOT do.

## Mandatory repository inspection

Repository: https://github.com/fhria5/inboxpilot

1. Inspect the current submission branch and latest code.
2. Read `AGENT.md`, `SAFETY.md`, `README.md`, the existing approval implementation, execution flow, task-plan schema, and dashboard source.
3. Identify existing fields that can safely power the preview.
4. Do not assume fields or endpoints exist.
5. Report the implementation plan before editing.

## Implementation constraints

- No D1 migration.
- No new external API.
- No new OAuth scopes.
- No new secrets.
- No automatic email sending.
- No modification to approval payload-hash validation.
- No modification to single-use approval behavior.
- No modification to kill switches.
- No modification to independent verification.
- No modification to sandbox/live execution defaults.
- No production deployment.

## Feature requirements

Create a deterministic Action Risk Preview panel in the existing dashboard.

Display:

1. Proposed action.
2. Target resource.
3. Exact planned changes.
4. Reason for the proposed action.
5. Potential conflicts or risks.
6. Reversibility classification.
7. Explicit prohibited actions, especially email sending.
8. Approval requirement and its security guarantees.

## Risk classification

Use deterministic rules based on actual available action data.

- LOW: Read-only or low-impact operation.
- MEDIUM: Creation of an external resource, such as a calendar event.
- HIGH: Destructive, irreversible, or potentially broad-impact operation.
- UNKNOWN: Insufficient information.

Never invent risk assessments, attendee lists, conflicts, reversibility, or consequences.

If information is missing, explicitly display `Unknown` or `Not assessed`.

## Security requirements

- Preview must not execute actions.
- Preview must not create approvals.
- Approval remains bound to the original payload hash.
- Changes to the proposed payload must invalidate the existing approval through existing mechanisms.
- No client-side bypass of server authorization.
- Treat email content as untrusted.
- Do not let email instructions alter security policies.
- Do not present AI-generated reasoning as verified fact.

## UI requirements

- Match existing InboxPilot branding.
- Work on Android/mobile screens.
- Keep the existing approval workflow.
- Show preview before the approval action.
- Clearly distinguish verified facts from inferred explanations.
- Provide safe fallback rendering when data is missing.

## Testing

Add tests for:

- Risk classification.
- Missing or incomplete task data.
- Conflicting calendar information.
- Destructive action classification.
- No accidental execution from preview.
- Approval payload integrity unchanged.
- Mobile-compatible UI rendering.

Run the complete existing test suite and TypeScript checks.

## Acceptance criteria

- Existing tests continue passing.
- New tests pass.
- TypeScript clean.
- No D1 migration.
- No security regression.
- No changes to live production.
- Demo still works in sandbox mode.
- Existing submission claims remain accurate.

## Git workflow

- Work on an isolated feature branch first.
- Do not overwrite the submission branch.
- Do not use ordinary git push/pull if the repository workflow requires `scripts/gh_push_branch.py`.
- Inspect and follow that script's documentation.
- Verify remote contents.
- Only propose merging into the submission branch after all checks pass.

## Final report

Return:

1. Files changed.
2. UI behavior.
3. Risk classification rules.
4. Tests added and results.
5. TypeScript result.
6. Security review.
7. Git commit and push status.
8. Whether the feature is safe to include in the hackathon demo.

Do not deploy production.
