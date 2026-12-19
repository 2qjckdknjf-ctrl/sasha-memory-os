# M20 — verified learning registry (MEM-1202-01 / MEM-1203-01)

Status: implementation slice on `cursor/m20-verified-learning-349c`. This is not a
runtime milestone and does not replace the frozen retrieval gates.

## Contract

- Versioned `skill`, canonical `master_prompt`, and `lesson` revisions store a
  content digest, provenance, scope, expiry, allowed principals, and rollback parent.
- A lesson also stores the exact tested SHA, artifact digest, original failure,
  and pass-after evidence.
- Promotion requires an independent reviewer. The author cannot approve the revision.
- Review, promote, revoke, and rollback require the workspace owner. Outside local
  mode the HTTP learning routes also require the API secret.
- Lesson failure and pass-after evidence use the same secret sanitizer as content.
- Failed tests, candidate/disputed/retracted sources, self-approval, wrong project,
  stale grants, and digest or SHA mismatch do not export.
- Replay of the same idempotency key or promotion returns one logical artifact.
- `learning.resolve` returns only the promoted revision allowed for that principal.
  Labels `latest` and `trusted` do not raise rights.
- Revoke stops the next consumer resolve. Rollback does not restore a revoked grant.
- One canonical master prompt is allowed per workspace.
- ChatGPT Mode A stays exactly seven tools. Learning tools are Cursor/owner ops.

## Apply boundary

Do not apply `20261219020000_m20_verified_learning_registry.sql` or deploy Edge
changes before this slice is merged and required CI has passed. Live Memory OS
bootstrap remains blocked in this environment without `MEMORY_OS_API_SECRET`.
The optional CSP adapter MEM-1210-01 is not part of this slice and is not a
release dependency.
