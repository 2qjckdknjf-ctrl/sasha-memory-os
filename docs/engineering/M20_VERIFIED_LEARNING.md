# M20 — verified learning registry (MEM-1202-01 / MEM-1203-01)

Status: merged on `main` as `ad3967b` (PR #137). This is not a runtime
milestone and does not replace the frozen retrieval gates.

## Contract

- Versioned `skill`, canonical `master_prompt`, and `lesson` revisions store a
  content digest, provenance, scope, expiry, allowed principals, and rollback parent.
- A lesson also stores the exact tested SHA, the source commit SHA, artifact
  digest, original failure, and pass-after evidence. The source SHA must equal
  the tested SHA. That check is separate from the content digest and the
  artifact digest. The matching SQL change is
  `20261219060000_m20_learning_source_sha_pin.sql`. It was applied after
  PR #150 merged and trusted main CI passed.
- `learning.propose` requires the caller's current project memory-write ACL on the
  HTTP and Cursor MCP paths, matching the SQL `has_acl` write check. A missing
  `project_id` is rejected before the revision is stored.
- Promotion requires an independent reviewer. The author cannot approve the revision.
- Review, promote, revoke, and rollback require the workspace owner and the
  caller's current project memory-write ACL. A missing `project_id` is rejected
  before the mutation. The matching SQL change is
  `20261219100000_m20_learning_mutation_acl.sql`. It is not applied until the
  slice PR is merged and trusted main CI passes. Outside local mode the HTTP
  learning routes also require the API secret.
- Lesson failure and pass-after evidence use the same secret sanitizer as content.
- Content that contains a command-shaped shell or network instruction is rejected
  on propose and promote, and a promoted revision with that content is hidden on
  resolve. Mentions such as the word `curl` without a command form stay allowed.
  The matching SQL guard is `20261219040000_m20_learning_executable_guard.sql`.
  It was applied after PR #145 merged and trusted main CI passed.
- Failed tests, candidate/disputed/retracted sources, self-approval, wrong project,
  stale grants, and digest or SHA mismatch do not export.
- Lesson approval and promotion also require `expected_artifact_digest` to equal the
  stored artifact digest. That pin is separate from the content digest. The matching
  SQL change is `20261219050000_m20_learning_artifact_digest_pin.sql`.
  It was applied after PR #147 merged and trusted main CI passed.
- Replay of the same idempotency key or promotion returns one logical artifact.
- `learning.resolve` returns only the promoted revision allowed for that principal.
  Labels `latest` and `trusted` do not raise rights. Resolve also requires the
  consumer's current project memory-read ACL and rechecks export eligibility:
  verified source, independent reviewer, and for a lesson the passed tests,
  matching source SHA, and artifact digest. An ineligible promoted row is hidden.
  The matching SQL change is `20261219070000_m20_learning_resolve_eligibility.sql`.
  It was applied after PR #152 merged and trusted main CI passed.
- A consolidation proposal stays a memory-conflict candidate. Approving that
  proposal does not promote a learning revision.
- Revoke stops the next consumer resolve. Rollback does not restore a revoked grant.
- One canonical master prompt is allowed per workspace.
- ChatGPT Mode A stays exactly seven tools. Learning tools are Cursor/owner ops.

## Apply boundary

`20261219020000_m20_verified_learning_registry.sql` was applied to project
`sasha-memory-os` (`vpxblcxsvlylqyldiuwr`) only after PR #138 merged as
`51719ef` and trusted main CI run `50430999445` passed. Live migration record:
`20261219022416` / `m20_verified_learning_registry`.

`20261219040000_m20_learning_executable_guard.sql` was applied to the same
project only after PR #145 merged as `e780c87` and trusted main CI run
`50454453652` passed:
`m20_live_retrieval=pass warmup_ms=1516 samples=12 failed=0 p95_ms=1747 threshold_ms=2000`.
Live migration record: `20261219063156` / `m20_learning_executable_guard`.
Live checks: prose mentioning `curl` is allowed, a `curl https://` command is
rejected, the insert/update trigger is present, `learning_revisions` RLS stays
forced, and `anon` plus `authenticated` cannot execute the promote RPC.

`20261219050000_m20_learning_artifact_digest_pin.sql` was applied to the same
project only after PR #147 merged as `5f6b4fc` and trusted main CI run
`50455363449` passed:
`m20_live_retrieval=pass warmup_ms=800 samples=12 failed=0 p95_ms=896 threshold_ms=2000`.
Live migration record: `20261219064113` / `m20_learning_artifact_digest_pin`.
Live checks: the previous 7-argument review and promote signatures are gone,
the 8-argument signatures require the artifact digest pin, the executable-content
guard remains on promote, `learning_revisions` RLS stays forced, and `anon` plus
`authenticated` cannot execute the new review or promote RPCs.

`20261219060000_m20_learning_source_sha_pin.sql` was applied to the same
project only after PR #150 merged as `24e6274` and trusted main CI run
`50456641110` passed:
`m20_live_retrieval=pass warmup_ms=1612 samples=12 failed=0 p95_ms=1822 threshold_ms=2000`.
Live migration record: `20261219065551` / `m20_learning_source_sha_pin`.
Live checks: `source_sha` is present, the previous propose signatures are gone,
propose, review, and promote reject a source SHA mismatch, the artifact digest
pin and executable-content guard remain, `learning_revisions` RLS stays forced,
and `anon` plus `authenticated` cannot execute the new propose RPC.

`20261219070000_m20_learning_resolve_eligibility.sql` was applied to the same
project only after PR #152 merged as `a55d9a8` and trusted main CI run
`50458104336` passed:
`m20_live_retrieval=pass warmup_ms=1444 samples=12 failed=0 p95_ms=920 threshold_ms=2000`.
Live migration record: `20261219071243` / `m20_learning_resolve_eligibility`.
Live checks: resolve still requires current project memory-read ACL, hides a
promoted row whose source is not verified or whose reviewer is the author,
rechecks lesson source SHA and artifact digest, `learning_revisions` RLS stays
forced, and `anon` plus `authenticated` cannot execute the resolve RPC.

The earlier main CI run `50428307912` on `ad3967b` remains failed:
`samples=12 failed=0 p95_ms=2296 threshold_ms=2000`. That receipt was not
retried and is not replaced by the later pass
`m20_live_retrieval=pass warmup_ms=1276 samples=12 failed=0 p95_ms=1247 threshold_ms=2000`.
The 2000 ms threshold is unchanged.

Live checks after apply: `learning_revisions` has RLS enabled and forced.
`anon` and `authenticated` cannot execute the learning RPCs; `service_role` can.
ChatGPT Mode A stays exactly seven tools. `memory-mcp` remains version 20 and
does not expose learning tools. A live RPC exercise was not run from this
environment because `MEMORY_OS_API_SECRET` is unset. Live Memory OS bootstrap
and `store-decision` writeback remain blocked for the same reason.
The optional CSP adapter MEM-1210-01 is not part of this slice and is not a
release dependency.
