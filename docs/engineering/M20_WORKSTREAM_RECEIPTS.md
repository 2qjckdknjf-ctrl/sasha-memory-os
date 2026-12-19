# M20 — isolated workstream receipts

Status: merged on `main` as `51719ef` (PR #138). This is not a runtime
milestone and does not replace the frozen retrieval gates.

## Contract

- A receipt stores the source snapshot digest, task and agent principal, branch,
  run, artifact digest, verdict, and bounded numeric metrics.
- Raw snapshot text, customer content, and secret-like values are rejected.
- An experimental receipt does not create or promote canonical memory.
- Only the workspace owner or the receipt principal can read it. A sibling
  principal is denied. `workstream.get` also requires the caller's current
  project memory-read ACL.
- Acceptance requires the workspace owner, a passing verdict, a matching
  artifact digest, and a reviewer who is not the author. `workstream.accept`
  also requires the caller's current project memory-write ACL.
- Revoke or teardown stops the next read. `workstream.revoke` requires the
  caller's current project memory-write ACL, in addition to the owner or
  author check. The matching SQL change is
  `20261219090000_m20_workstream_receipt_acl.sql`. It was applied after PR #157
  merged and trusted main CI passed.
- `workstream.propose` requires the caller's current project memory-write ACL on
  the HTTP, Cursor MCP, and SQL paths. A missing `project_id` is rejected before
  the receipt is stored. The matching SQL change is
  `20261219080000_m20_workstream_propose_acl.sql`. It was applied after PR #155
  merged and trusted main CI passed.
- Replay of the same idempotency key returns one receipt only to the owner or
  the receipt principal. A sibling replay is denied, and a revoked receipt is
  not returned.
- ChatGPT Mode A stays exactly seven tools. Cursor full-profile MCP exposes
  `workstream.propose`, `workstream.get`, `workstream.accept`, and
  `workstream.revoke`. These tools are not added to `memory-mcp`.

## Workload identity

WAG remains an optional adapter candidate. This slice does not add a new auth
runtime. Without verified issuer access, WAG stays `BLOCKED`.

## Apply boundary

`20261219030000_m20_workstream_receipts.sql` was applied to project
`sasha-memory-os` (`vpxblcxsvlylqyldiuwr`) after PR #138 merged as `51719ef`
and trusted main CI run `50430999445` passed:
`m20_live_retrieval=pass warmup_ms=1276 samples=12 failed=0 p95_ms=1247 threshold_ms=2000`.
Live migration record: `20261219022420` / `m20_workstream_receipts`. The
learning migration was applied in the same window as
`20261219022416` / `m20_verified_learning_registry`.

Main CI for `ad3967b`, run `50428307912`, remains failed:
`samples=12 failed=0 p95_ms=2296 threshold_ms=2000`. That receipt stays failed.
The later pass does not erase it. The 2000 ms threshold is unchanged.

Main run `50428307912` overlapped `live-control-center-e2e`, and the earlier
green main run `50425208226` overlapped the same way. The slow sample spent
about 1.8 s before `api_validate_secret` completed. Postgres execution for that
RPC stayed in milliseconds, and no control-center RPC completed during the slow
sample. This record does not treat that overlap as the cause and does not retry
the failed gate.

Live checks after apply: `workstream_receipts` has RLS enabled and forced.
Workstream RPCs execute only as `service_role`. The live
`app.api_propose_workstream_receipt` definition contains the owner-or-principal
check and the revoked-receipt refusal. ChatGPT Mode A stays exactly seven
tools. `memory-mcp` remains version 20 and `worker-ticks` remains version 7.
A live RPC exercise and Memory OS writeback were not run from this environment
because `MEMORY_OS_API_SECRET` is unset.

`20261219080000_m20_workstream_propose_acl.sql` was applied to the same
project only after PR #155 merged as `7a79a92` and trusted main CI run
`50460746357` passed:
`m20_live_retrieval=pass warmup_ms=1187 samples=12 failed=0 p95_ms=1528 threshold_ms=2000`.
Live migration record: `20261219074126` / `m20_workstream_propose_acl`.
Live checks: `app.api_propose_workstream_receipt` now requires current project
memory-write ACL, still requires the owner-or-principal check, and still
refuses a revoked receipt on replay. `workstream_receipts` RLS stays enabled
and forced. `anon` and `authenticated` cannot execute the propose RPCs;
`service_role` can. ChatGPT Mode A stays exactly seven tools. `memory-mcp`
remains version 20 and `worker-ticks` remains version 7. A live RPC exercise
and Memory OS writeback remain blocked because `MEMORY_OS_API_SECRET` is unset.

`20261219090000_m20_workstream_receipt_acl.sql` was applied to the same
project only after PR #157 merged as `a9f4a97` and trusted main CI run
`50462474643` passed:
`m20_live_retrieval=pass warmup_ms=1615 samples=12 failed=0 p95_ms=1893 threshold_ms=2000`.
Live migration record: `20261219080047` / `m20_workstream_receipt_acl`.
Live checks: get requires current project memory-read ACL and still requires
the owner-or-principal check. Accept requires current project memory-write ACL
and still refuses self-approval. Revoke requires current project memory-write
ACL and still requires the owner or author. `workstream_receipts` RLS stays
enabled and forced. `anon` and `authenticated` cannot execute the get, accept,
or revoke RPCs; `service_role` can. ChatGPT Mode A stays exactly seven tools.
`memory-mcp` remains version 20 and `worker-ticks` remains version 7. A live
RPC exercise and Memory OS writeback remain blocked because
`MEMORY_OS_API_SECRET` is unset.
