# CORE-1202-01 — runtime and third-party kit inventory

Date: 2026-12-19  
Inspected main: `d39f289cdcc28f37e5dfecfaaae22b0aa4fd7d5b`  
This is a read-only inventory. It is not a runtime milestone and does not
change M20 gates.

## Verdict

| Scope | Result |
|---|---|
| Docker Sandboxes / third-party kit in this repository | `NOT_APPLICABLE` |
| Container runtime on this inventory host | `HOST_NOT_RUN` |
| Docker Sandboxes CVE-2026-136998 remediation | not claimed |

An ordinary API `Dockerfile` is not a Docker Sandboxes binding. The missing
component was not installed. This host result is not a secure-runtime PASS.

## Repository inventory

Checked `apps/api/Dockerfile`, `.github/workflows/ci.yml`, `apps/local-agent`,
and repository search for sandbox kit, service binding, and credential broker
paths.

- The only image definition is `apps/api/Dockerfile`: `node:22-bookworm-slim`,
  pnpm `9.15.9`, API plus MCP gateway sources, listen `8787`.
- CI builds and runs that API image as `memory-os-m6`. That job is the hosted
  API container check, not a Docker Sandboxes launch path.
- README documents the same API image for local or Fly-style runs. Fly deploy
  remains deferred.
- `apps/local-agent` has no Docker, sandbox-kit, or credential-broker launch
  path.
- No sandbox kit digest, approved proxy host, kit mount, or revoke lease is
  present in the repository.
- Dedicated Memory OS Supabase project remains `vpxblcxsvlylqyldiuwr`. This
  inventory did not use AISTROYKA or HiAir credentials or data.

Because the Sandboxes component is absent, the negative cases for a changed
destination, redirect, stale lease, kit digest, and broker refusal were not
applicable and were not simulated as a real sandbox test.

## Host inventory

This Cloud Agent host:

- `uname`: Linux `6.12.120+` x86_64
- `docker`, `podman`, and `nerdctl` are not on `PATH`
- `/var/run/docker.sock` is absent

The host cannot start the API image, inspect a running sandbox, or confirm a
kit version. That is `HOST_NOT_RUN`.

## Boundaries

- Live Memory OS bootstrap and `store-decision` were not available:
  `MEMORY_OS_SUPABASE_URL` and `MEMORY_OS_API_SECRET` are unset.
- ChatGPT Mode A stays exactly seven tools.
- Main CI for `d39f289`, run `50434780706`, passed:
  `m20_live_retrieval=pass warmup_ms=1911 samples=12 failed=0 p95_ms=1318 threshold_ms=2000`.
- The earlier failed main receipt on `ad3967b` stays failed. The 2000 ms
  threshold is unchanged.
- PR #142 live retrieval passed at `p95_ms=1974` and was not retried.
