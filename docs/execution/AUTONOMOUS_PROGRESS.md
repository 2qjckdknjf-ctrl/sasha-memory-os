# Autonomous progress — M20 consolidation proposal (PR #132)

**Superseded on 2026-12-19.** This note is the 2026-11-28 working record.
PR #132 later merged as `f140a97215c6fcb097ace747dbaa6c7d31aa2f94`. The
forward-fix migration was applied live, and `docs/engineering/CURRENT_STATE.json`
records `m20ConsolidationProposalReview.status` as
`MERGED_AND_APPLIED_LIVE_DECIDE_NOT_RUN`. Live decide E2E and Memory OS
writeback remain blocked without `MEMORY_OS_API_SECRET`. Do not treat the
2026-11-28 "not done" list below as the current tip.

Date: 2026-11-28  
Branch: `feat/m20-consolidation-proposal-only`  
Worktree: `/Users/alex/MAMORYOS/worktrees/m20-consolidation-proposal`  
Base: `origin/main` `47c8361`

## Done

- Proposal-only consolidation review gate (PR #132) kept as Draft; no merge.
- Bugbot five findings re-verified against HEAD `8db698c` (service_role grants). Autofix SHA `952c309` was **not** cherry-picked: different parent (`9974180`).
- Code fixes: preserve decided conflicts on re-detect; approve survivor = newer `recorded_at`; list `validTo`; domain `newerRecordedPair`; web proactive+project_id + proposal count.
- Additive live forward-fix: `20261128120000_m20_consolidation_proposal_review_fix.sql` (CREATE OR REPLACE only).

## Tests (local)

- `@memory-os/domain` 9 passed
- `@memory-os/db` 75 passed
- `@memory-os/retrieval` 39 passed
- `@memory-os/worker-consolidation` 11 passed
- `@memory-os/api` 232 passed / 15 skipped
- `m20_privacy_compliance_gate_pack` 4 passed
- typecheck domain/api/web/worker green

## Explicitly not done

- Production apply of `20261128120000_*` — **BLOCKED** (owner permission required). Live already has original `m20_consolidation_proposal_review`.
- Merge to protected `main`.
- Independent review of PR #132.
- Nov 28 full differential-evidence store (PARTIAL: conflict resolution/audit already hold keeper/duplicate/reason/detector).
- ChatGPT MCP / Fly API (deferred).
- Paid APIs.

## Next

Independent review of PR #132 → owner apply of forward-fix on `vpxblcxsvlylqyldiuwr` → live decide E2E → merge when review passes.
