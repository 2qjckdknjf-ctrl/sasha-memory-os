# Cursor execution tasks — Sasha Memory OS — 2026-12-02

Цель: выполнить только оставшиеся разрешённые CORE-1202-01 и MEM-1202-01 gaps в текущем Memory OS, сохранив mandatory completion plan, M18 lifecycle и M20 gates. Этот файл не разрешает новую платформу агентов или автоматическое обучение.

## 0. Обязательный bootstrap

Ожидаемый repo `2qjckdknjf-ctrl/sasha-memory-os`. Прочитай все применимые AGENTS и `.cursor/rules/memory-os-lifecycle.mdc`, затем перед substantial work выполни:

```bash
node scripts/cursor-mcp-session.mjs bootstrap --project-id 44444444-4444-4444-8444-444444444402
```

Проверь canonical completion plan, actual fresh context/source freshness, branch/HEAD, fetched origin/main, working tree и текущие PR. Нельзя заменять bootstrap default project, offline memory store или чужим AISTROYKA/HiAir project. Если обязательная live Memory boundary недоступна, substantial work BLOCKED по AGENTS; сохрани конкретный receipt и не имитируй context.

Snapshot при подготовке: main `47c8361b5b6369934bb4049e241f7afcc51f7630`; planning#124 `fea476d350984f82a8269b36b3943f47b03814cc`; #132 `f6d13b93a345fa698f9679fe1d6c1f0dc4f9137d`. Planning ref `origin/roadmap/weekly-ai-reconciliation-2026-11-10` содержит необходимые pending sections в M20 doc; не игнорировать потому, что они не в main. Более свежий main/PR имеет приоритет; никогда не накатывать старое planning дерево на новый runtime.

Свежий context read2Dec20:07:44UTC имел STALE source freshness/newest29Nov и исторический M20.4 LIVE PASS26Nov; это не текущий service PASS. Canonical decision `ce22223e-4001-4368-9d10-cbcfa8c00f6b` подтверждает mandatory M15–M20 completion order. Перед feature implementation проверь его текущий статус.

Сохрани user changes, работай из изолированной branch/worktree, один bounded slice/PR. Не соединяй dependency repair, #132 consolidation и skills exporter в одном diff. Не дублируй существующие modules/tests/PR. Выполняй готовую разрешённую работу, а не заканчивай одним предложением плана; остановка только на реальном обязательном gate.

## 1. Current prerequisites: security и mandatory gates

Прежде MEM-1202-01:

- Перепроверь [Dependabot46829937078](https://github.com/2qjckdknjf-ctrl/sasha-memory-os/actions/runs/46829937078). Из прочитанного exact-main log: react-router latest-resolvable7.18.2, lowest-non-vulnerable7.18.5, security_update_not_possible. Current lockfile содержит react-router-dom7.18.2→react-router7.18.2; не утверждай exploit.
- Проверь actual dependency/advisory/registry resolution и совместимый minimal update на текущую безопасную версию. Меняй нужный manifest/lockfile slice, не весь stack. Не добавляй blind override, не подавляй audit/gate. Сохрани Node22/pnpm9.15.9, tests/typecheck/lint/dependency audit/CI.
- Existing #132 — proposal-only consolidation, stale/repeatedly-disproven detectors, independent review/apply/rollback; не повторяй её feature. Green exact-head CI46187083994 не означает merge/live apply. Проверь latest review/migration preflight/CI; #122 — отдельный older conflicting proposal, не интегрировать автоматически.
- Выполни remaining mandatory M15–M20 prerequisites в разрешённом scope прежде новой capability. Если required live gate blocked, подготовленные specs могут остаться planned, но skill implementation/promotion не объявляй completed.

AGENTS содержит устаревшую фразу о no-op lint: actual main package.json задаёт `eslint --max-warnings=0 .`. Следуй реальному script и CI; отдельно исправь factual docs только если входит в bounded slice, не ослабляя lifecycle.

## 2. CORE-1202-01 — P0 реальный runtime / third-party kit audit

Прочитай package/lockfile, `apps/api/Dockerfile`, CI, local-agent launcher и MCP/authz boundary; через rg найди Sandboxes/kit/service bindings и current host manifests. Обычный API Dockerfile не означает Docker Sandboxes.

- Read-only inventory actual component/version/origin, kit/artifact digest, workdir/mounts/network, approved service/proxy host, credential scope/expiry и revoke mechanism. Docker Desktop/Engine/Sandboxes учитывать отдельно. Секреты не выводить.
- Docker Sandboxes CVE-2026-136998: affected >=0.43.0,<0.55.0, fixed>=0.55.0; previously approved binding + modified third-party kit меняет credential destination. Источники [security](https://docs.docker.com/security/security-announcements/), [release notes](https://docs.docker.com/ai/sandboxes/release-notes).
- Компонент отсутствует → evidence+NOT_APPLICABLE, не устанавливать. Host недоступен → HOST_NOT_RUN, не считать secure. При actual affected use узко прекратить affected launch path, подготовить совместимое обновление/rollback и revalidate approval/destination.
- Negative cases применимого boundary: destination changed after approval, redirect, stale/revoked lease, wrong project, root credential visibility, kit digest changed, broker unavailable. Нужны refusal/no egress evidence; contract mock не объявлять real sandbox test.
- Dedicated Memory DB/project сохраняются; product DB/credentials/data не используются. No second credential store.

## 3. MEM-1202-01 — только после разрешающих gates

Цель первой slice — typed verified-fix skill proposal/envelope и evidence eligibility поверх текущих memory/review/provenance paths. Сначала `rg` по всему repo/open PR: lesson/skill/export/promote/approval; если уже есть, доработай реальные gaps. Не создавай parallel store или второй approval pipeline.

Обязательные файлы для чтения:

- `packages/domain/src/types.ts`, `memory.ts`, `store.ts`.
- `packages/schemas/src/memory.ts`, `capturePolicy.ts`, `chatgptWritebackPolicy.ts`, `romaIntegrationContract.ts`.
- `packages/authz`, actual API/SQL approval transitions/capture idempotency.
- `packages/retrieval/src/consolidate.ts` и existing #132 diff/tests.
- M20 doc/gate pack, current Context/Control Center receipt contracts.

### 3.1. Eligibility отделить от current retrieval truth

`isCurrentTruth` включает candidate/active/verified. Это намеренная retrieval семантика, не разрешение на executable export. Не меняй глобальную семантику ради skills.

Versioned proposal минимально связывает:

- originating project/repo и exact commit/diff digest;
- sanitized reproduction/failure class и minimal generic lesson;
- actual test command/result, exact tested SHA и immutable CI/run evidence;
- independent reviewer principal и valid approval ref, bound к artifact content hash;
- publisher, content checksum/version/license, authorized data/project/tool/egress scope;
- validity/expiry/revocation, superseded version/rollback parent, source event и dedupe key.

Missing/stale evidence → candidate/BLOCKED. Source must be verified + independently approved specifically for permitted export. Это две разные проверки: tested_code_sha == source_code_sha для исправленного кода; actual_artifact_sha256 == approval.artifact_sha256 для экспортируемого skill artifact. Нельзя сравнивать Git code commit SHA с content SHA256 skill artifact. Passing self-report, generic current truth, confidence score, reviewer model text или green CI другого SHA недостаточны.

### 3.2. Минимальная реализация

1. Добавь schema/validation только если отсутствует, используя existing metadata/provenance patterns; не делай unnecessary SQL migration/new memory type.
2. Привяжи proposal к existing candidate/review path. Promotion выполняется только trusted independent actor по текущему authz, approval scopes и effect/idempotency guard; no self-approval.
3. Экспорт разрешённого generic artifact возвращает pinned manifest/receipt, без raw secret/customer payload или cross-tenant retrieval. Customer code допускается только при подтверждённых source/sharing rights; default не переносить.
4. Consumer (Growth/ROMA/Cursor) проверяет publisher/hash/version/currentACL/revoke; execution permissions у consumer не расширяются. Lesson text untrusted, не system prompt.
5. Supersede/retract/revoke делают artifact неeligible и инвалидируют нужный consumer cache. Rollback only to valid independently approved prior version, не resurrection revoked scope.
6. Если после current implementation review exporter требует новую architecture/migration за пределами slice, заверши конкретный schema/spec+tests и обозначь следующий gated slice, не изобретай platform.

### 3.3. Необходимые negative tests

Расширяй существующие semantic tests; не повторяй gates, которые уже покрывают тот же путь. Минимальный набор новых рисков:

- Source candidate/active/disputed/retracted/deleted → no verified skill export.
- Missing/failed tests; tested_code_sha≠source_code_sha; отдельно actual_artifact_sha256≠approval.artifact_sha256; changed payload/permissions after approval; expired/revoked approval; self-approval.
- Wrong tenant/project/actor, forbidden data classification, secret canary, malicious shell/network instruction, oversized artifact; content hash pin не даёт scope.
- Duplicate/concurrent proposal/promotion/replayed capture → один logical artifact; cross-project idempotency-key reuse rejects.
- Revoke/supersede after caching, consumer with stale ACL, rollback to revoked version.
- #132 consolidation proposal remains candidate, cannot directly promote lesson; retrieving useful candidate never authorizes execution.

Positive fixture: exact tested verified source + independent scoped approval yields one reproducible artifact with provenance and permitted read-after-write receipt. Denied fixtures produce no verified write or export side effect.

## 4. Неизменные M20 acceptance criteria

- Exactly200 frozen ACL-aware cases, Recall@10≥95%, confirmed ACL leakage0.
- M13 ranking `hybrid-rrf+m13-s06-v1`, only allowed bounded read-only agentic retrieval, no writeActionsAttempted.
- 60-operation soak плюс предусмотренные bounded probes; hybrid p95≤2,000ms / agentic p95≤8,000ms, routing/dedupe, explicit project и no API/MCP failures.
- Live: one warm-up+12 sequential read-only samples; deadline4,000ms, p95≤2,000ms, любой failure включая warm-up fails gate; no automatic retry.
- Five-field sanitized failure diagnostics сохраняются; no endpoint/query/headers/exception bodies/payload.
- 30-task model/skill pilot не заменяет frozen corpus. No new global cache/cross-project DB.

Меняй эти границы только отдельным явно утверждённым requirement change, не для прохождения теста.

## 5. Actual commands и evidence

Используй Node22 и repo pin pnpm9.15.9 (`corepack pnpm@9.15.9` либо `npx pnpm@9.15.9` если shim broken). Проверяй actual package scripts прежде запуска:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm audit --audit-level=moderate
```

В scope schema/retrieval/authz можно сначала запустить affected package tests через существующие scripts. Required CI также проверяет local-agent build, hosted API container и ephemeral contracts. Не запускай production SQL/deploy как часть unit verification.

Required M20 paths после readiness/authorization: `scripts/ci-ephemeral-shared-memory-smoke.sh`, `scripts/m20-routing-dedupe-load.sh`, `scripts/m20-performance-soak.sh`, `scripts/m20-live-retrieval.sh`. Их actual inputs/readiness прочитать до запуска. Live gate требует доступные authorized dedicated Memory secrets; не печатай их и не заменяй in-memory PASS.

Не повторяй valid exact-SHA evidence без нового diff/конкретного риска; для изменённого head выполни remaining relevant и required gates. Flaky/failed evidence не стирать и не ретраить до green без исправленного объяснения.

## 6. PR, current plan и окончание

Один bounded diff, independent review, exact-head required CI; resolved findings и authorized merge до любого deployment/migration/milestone. Не переносить whole planning tree в main, сохранить новый main и pending requirements, никаких force-push/discard unrelated changes.

После действительно authorized merged milestone — existing store-decision с explicit project UUID, unique dedupe key, PR/mergeSHA/test results/blockers/next slice и mandatory memory.get read-after-write. До merge milestone не записывать. Формат окончательного отчёта: IDs DONE/PARTIAL/BLOCKED, reused code, exact changed files, current refs/PR, tests+exit/evidence, live NOT_RUN/blocker, next bounded slice. Planned/export schema не объявлять completed skills system.
