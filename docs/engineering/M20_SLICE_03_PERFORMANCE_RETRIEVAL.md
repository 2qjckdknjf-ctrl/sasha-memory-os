# M20 Slice 03 — performance and retrieval quality gate

Status: **production PASS 2026-10-15**. PRs `#115`–`#117`, trusted-main CI
and CodeQL are green; exact seven-tool live MCP read-after-write passed with
steady-state p95 `1750 ms`. Memory OS receipt:
`1e618a29-8ba6-4da4-871a-d6530863cf2a`.

Official pack: `m20-s03-v1`

## Release gates

- Frozen retrieval corpus: exactly 200 ACL-aware cases from
  `tests/eval/golden_retrieval.json`.
- Quality: Recall@10 must be at least 95%; confirmed ACL leakage must remain
  zero. The implementation baseline is 183 relevant cases, Recall@10 `1.0`,
  ACL leakage cases `0`.
- M13 regression: ranking remains `hybrid-rrf+m13-s06-v1`, the only agentic
  retrieval tool remains `memory.search`, the budget remains bounded, and
  `writeActionsAttempted` remains zero.
- Bounded load/soak: five waves reuse the M14 API/MCP harness at concurrency
  three and two rounds per wave. The mandatory run contains 60 operations plus
  five bounded agentic retrieval probes on the ephemeral Supabase stack,
  requires zero API/MCP failures, preserves the M14 hybrid p95 target of 2,000
  ms, enforces the agentic p95 target of 8,000 ms, logs no payload bodies, and
  produces only idempotent candidate captures.
- Routing and dedupe under load: 16 concurrent database capture calls with one
  key must produce one source event, artifact, processing job, and outbox row;
  40 project-ref resolutions must have precision `1.0`; cross-project reuse of
  the same key must be rejected.
- Live check: one bounded warm-up followed by 12 sequential authenticated,
  explicit-project, read-only `memory.search` calls runs against the production
  Edge MCP when live preflight is ready. The steady-state p95 target is 2,000
  ms and response bodies are never printed. Burst pressure remains covered by
  the 60-operation soak and the separate 16-way dedupe/concurrency gate.
- The Edge MCP keeps a bounded five-minute, 128-entry isolate-local query
  embedding cache. Identical requests share one in-flight provider call; failed
  or fallback loads are evicted and retried. Cache keys are SHA-256 digests, not
  query text. This removes repeated provider latency without changing ranking
  weights, persisting queries, or logging payloads.
- Every external read-only query-embedding request has a 700 ms fail-closed latency
  budget. A slow, empty, or failed provider response falls back to the existing
  deterministic local vector while the database preserves ACL-scoped
  structured/text retrieval. Transient fallbacks are not cached, so a later
  request may recover semantic ranking without a deployment. Capture/write
  embeddings bypass this query cache and budget, so they cannot share or persist
  a degraded read-path fallback and cannot make retrieval inherit an unbounded
  write-path provider call.
- A transient provider fallback is never compared with stored provider vectors.
  The request degrades to the same ACL-scoped structured/text search instead of
  widening SQL candidates with incompatible hash-vector matches; later requests
  retry the semantic provider normally.
- Edge search uses a service-role-only bounded wrapper around the authoritative
  ACL/ranking RPC. It fetches a bounded candidate pool of at least 24 and at
  most 50, applies RRF, then returns 12 hits by default or an explicit `limit`
  from 1 to 50. Graph fusion reapplies the same requested limit. This preserves
  Recall@10 headroom while preventing unbounded memory bodies and vectors from
  crossing the database/Edge boundary.

## Failure diagnostics — 2026-11-27

The live runner now emits one bounded `m20_live_retrieval_failure` JSON record
per failed attempt, followed by the existing failing summary and nonzero exit.
Only five fields are allowed: `sampleIndex`, `phase`, `failureClass`,
`httpStatus`, and `durationMs`. Index zero identifies the warm-up; indices
1–12 identify the default measured attempts. Phases distinguish a request that
did not return headers, response-body consumption, and response-contract checks.
Failure classes distinguish deadline timeout, other abort, transport error,
HTTP error, invalid JSON, JSON-RPC error, MCP tool error, and missing result.
HTTP status is null until headers have been received. No endpoint, project ID,
query, header, exception message/cause, or response content enters these records.

The defaults remain one warm-up plus 12 sequential samples, a 4,000 ms request
deadline and a 2,000 ms steady-state p95 limit. Any failed attempt, including
the warm-up, still fails the gate even if the successful samples meet p95.
There is no automatic retry or change to retrieval, ACL, SQL, or deployment.

The earlier run [45985923386](https://github.com/2qjckdknjf-ctrl/sasha-memory-os/actions/runs/45985923386)
reported 11 successful measured samples, one failure and p95 1,751 ms, but did
not retain the failure category. A transport timeout is only a hypothesis for
that historical event. These diagnostics make future failures actionable;
they do not establish that the service incident has been repaired.

## Idempotency hardening

Migration `20261015220000_m20_capture_idempotency_scope_guard.sql` serializes
manual capture retries by workspace/provider/key. A replay succeeds only when
actor, project, event type, sensitivity, checksum, title, filename and MIME
match the original request. A scope or payload mismatch fails closed with an
idempotency conflict instead of returning a receipt from another project.

## Safety boundaries

- No verified memory is created by the load fixture.
- The live performance gate is read-only.
- Every call uses explicit canonical project `…4402`; there is no default or
  AISTROYKA fallback.
- Fixture rows are removed after the database concurrency check.
- No token, memory body, ciphertext, or response payload is printed.
- This slice does not change retrieval weights or widen ACL.

## Acceptance evidence required after merge

- PR CI and CodeQL green; latest Codex review has no unresolved finding.
- Trusted-main CI green, including ephemeral 60-operation soak plus agentic probes, concurrent
  routing/dedupe SQL, shared-memory E2E, live Edge retrieval, and live Control
  Center.
- Production migration applied only after the merged main checks are green.
- One Memory OS milestone with PR, merge SHA, CI identifiers, Recall@10,
  latency, routing/dedupe evidence, blockers, and read-after-write receipt.

## Weekly AI reconciliation — 2026-11-10

**Period:** 2026-11-03 through 2026-11-10. **Status:** planning-only, not implementation or deployment. Existing canonical IDs, P0 gates and historical records take precedence. Reconcile with currently open PRs and exact HEAD before marking any item DONE. Evidence = reproducible tests + independent review + SHA + deployment/device receipt where applicable. Source ideas: OpenAI engineering/CAD and agent safety, GitHub Xcode and review telemetry, AI Engineer talks on durable SDLC, factual numeric provenance, adaptive worker economics, rollback, memory validity, and new Anthropic/Meta model announcements. Vendor benchmarks are not local acceptance evidence.

| Priority | Existing workstream / ID | Incremental action and acceptance |
|---|---|---|
| P0 | M20 reliability/privacy/GA | Finish existing M20 security, RLS, disaster recovery, retrieval and production acceptance; preserve verified M19 ChatGPT↔Cursor integration. |
| P1 | Existing provenance / temporal model | Introduce or verify experience validity: event→outcome→verified lesson, applicability by repo SHA/tool version, expiry/revalidation, superseded/contradicted statuses; do not create a second memory. |
| P1 | Agent handoff evidence | Persist task/attempt IDs, source SHA, policy revision, permissions, tool actions, reviewer verdict, external-effect reconciliation and compensating action; ACL enforced on retrieval. |
| P2 | Knowledge comparison | Benchmark retrieval against alternative RAG approaches only after M20, without migrating the canonical store. |

**Implementation order:** close existing P0 first; P1 in bounded non-production pilots; P2 only after evidence-based decision. Owner: project engineering lead (assignment TBD); independent reviewer: ROMA/security or domain QA (assignment TBD). No auto-merge, production writes, payments or live trading from this roadmap update.

**Cross-project dependency:** Grow OS orchestrates; ROMA enforces independent policy/verification in Aistroyka-web; Sasha Memory OS stores permission-scoped evidence. Trading repository/runtime remains unverified; shared trading requirements are point-in-time market data, deterministic calculations, independent risk limits, exchange-state reconciliation, paper trading and kill switch, with no autonomous live orders.


### AI feature delta — 2026-11-11

These are **proposed additions to existing workstreams** from the November 11 intelligence review, not claims of shipped functionality or verified vendor capabilities. Validate official release/API/pricing availability before selecting any provider; independent exact-SHA acceptance and existing P0 gates remain mandatory.

- **P1 / training-data trust:** verified agent lessons are not automatically trusted fine-tuning examples; attach source, tool trace, approval, model/harness version, expiry, contamination/backdoor-test result and permission scope before export. Never train on raw untrusted prompt-injection text without review.
- **P1 / cross-modal continuity:** store consented voice/text/UI task handoffs under one durable ID and policy version; interrupted sessions preserve state without duplicating tool effects. Enforce project ACL and retention.
- **P2 / retrieval benchmark:** test new model candidates on same temporal/provenance tasks, avoiding claims that model performance replaces source integrity.

**Acceptance rule:** record baseline, owner, independent reviewer, test corpus, security/privacy gates, cost per verified task and explicit decision (adopt / defer / reject). No autonomous production actions or merge authorized by this documentation.


## Gap-only AI roadmap reconciliation — 2026-11-20

**Review period:** 2026-11-12–2026-11-20. Compared this branch with `main` and the existing Nov 10/11 reconciliation. Only incremental acceptance conditions and candidate evaluations are recorded; pre-existing capabilities must not be rebuilt. **PLANNING ONLY / NOT IMPLEMENTED / NOT MERGED.** The owner and independent reviewer remain TBD until assigned. Recheck exact HEAD, CI and production receipts before any DONE status.

| Priority | Existing owner / workstream | Newly identified gap / acceptance evidence |
|---|---|---|
| P0 | Existing M20 privacy / reliability / GA | Close outstanding trusted-main production and ACL/DR/performance gates before any new capability; M19 shared ChatGPT↔Cursor memory is already implemented. |
| P1 | Existing temporal provenance and agent history | Persist append-only task state changes, incident hypotheses, independent counterchecks, post-deploy verification, tool/model/skill version and exact source SHA with bounded retention; store evidence, not agent self-reported success. |
| P1 | Existing ACL / agent handoff | Validate transitive originator/recipient data restrictions across project/tenant and child-agent retrieval; stale, contradicted and superseded knowledge must not silently become authoritative. |
| P1 | Existing experience quality | Skill-eval outcomes and verified failure lessons must be versioned and revalidated after tool/model changes; raw external instructions never trusted as training examples. |

**Source references:** [OpenAI Performance Factory](https://openai.com/index/how-openai-performance-factory-keeps-chatgpt-fast/), [Google Mirror Dimension](https://blog.google/security/mirror-dimension-for-agents/), [OpenAI frontier risk controls](https://openai.com/index/managing-frontier-ai-risk/). Other recent model/vendor announcements are *candidates requiring independent availability and price validation*, not approved dependencies. No new runtime privileges, model installation, migrations, payments, deployment, PR merge, or trading orders are authorized by this document.


## Codex / Cursor execution delta — 2026-11-24

Planning only. Reconcile current main and active PRs first; preserve M19 shared memory and existing M20 gates. Vendor candidates require upstream verification.

- P0 existing M20 ACL/privacy: redact secrets before persistence and egress, final provider allowlist, retention verification, transitive principal/recipient restrictions, synthetic revocation drill.
- P1 existing retrieval: evaluate OmniEVIE-4B multimodal retrieval with page/time provenance, Recall@K, latency, ACL negatives and storage cost; no second memory store.
- P1 existing experience/evidence: version reusable task templates, LoRA/skill/model provenance, requirement-to-test receipts and independent verdict; distinguish NOT_RUN/UNKNOWN/FAIL; no raw untrusted traces as training data.

Codex/Cursor: map gaps to existing IDs, implement only missing functionality on separate branch, preserve tests, report exact SHA, independent verdict, reproducible tests and blockers. No auto-merge or production changes. Owner/reviewer TBD.


## Cursor execution specification — 2026-11-26

Planning-only delta for 25–26 November. Read current main and active implementation PRs first; map to existing IDs, implement only confirmed gaps. Vendor claims require primary-source verification. Existing P0 gates remain first. Proposed numerical thresholds are initial configurable test defaults, not measured results. No auto-merge, deployment, purchases, ad activation or live trading. Owner/reviewer TBD.

### P1 — existing M20 provenance / retrieval
Preserve M19 and current M20 gates. Extend existing evidence schema only if missing: skill/model/runtime version and hash, source first-available timestamp, observation timestamp, task/attempt ID, independent verdict, contradictory evidence and supersession. MCP task handoff retains ACL and consent; no secrets or untrusted skill instructions persisted as trusted memory. Test cross-tenant denial, replay, stale/superseded records, historical cutoff leakage and retrieval latency/Recall@K. Store model benchmark receipts from Growth with exact environment and cost; no second memory store.

### Cursor delivery contract
Work in a separate implementation branch; report gap matrix, changed files, reproducible commands, test receipts, exact commit SHA, independent verdict, rollback and remaining blockers. Never mark DONE from documentation/build alone. Stop on missing authorization, hardware access or provider compatibility; report NOT_RUN rather than fabricate evidence.


## Cursor / Codex execution delta — 2026-11-27

Planning-only extension to November 26 specification. Reconcile current main, active PRs and actual code before execution; map to existing IDs, implement only confirmed gaps. P0 blockers first. Vendor claims from daily digest require primary-source verification before adoption. Numerical corpus sizes are proposed test defaults, not measured results. Owner/reviewer TBD.

- P1 existing M20 consolidation: audit current memory lifecycle before implementation. Add proposal-only consolidation to existing pipeline if missing: detect contradictory/stale/repeatedly disproven memories, attach original evidence, propose correction/supersession with reason and scope; independent reviewer approves before trusted retrieval. Preserve audit history subject to retention/deletion policy, ACL, version and rollback; never rewrite security rules or silently elevate unverified traces.
- Acceptance: fixtures for false memory causing repeated failure, contradictory sources, stale version, cross-tenant denial, rejected proposal, approved supersession and rollback; measure retrieval correctness/Recall@K, latency and repeat failure rate before/after. Store three-run Model Arena receipts with functional/security verdicts and environment provenance. Preserve M19 and current M20 release gates.

Delivery: separate implementation branch, baseline and gap matrix, reproducible tests, exact SHA, independent verdict, rollback and blockers. No automatic merge, production deployment, purchases or live trading. Sources for verification: https://huggingface.co/nvidia/Nemotron-3.5-Parse ; https://onchainbench.ai/methodology ; https://www.perplexity.ai/en-GB/hub/blog/freeze-the-web-with-perplexity-time-machine ; https://openclaw.ai/blog/shellbench ; https://sakana.ai/marlin-update-2/ .

## Cursor / Codex execution delta — 2026-11-28

PLANNING ONLY. Owner requested incorporation of daily AI review. Reconcile current main, exact HEAD, active PRs and existing task IDs before execution; implement only verified gaps, existing P0 release blockers first. Numerical corpus sizes are proposed, not measured. Verify upstream release/license/runtime/privacy before adoption. Owner/reviewer TBD. No automatic merge, deployment, production mutation, purchases, external publication or live trading.

- P1 existing M20 evidence/provenance: persist verified differential discrepancies, baseline/candidate SHA, fixture/hash, expected/observed normalized output, root cause hypothesis, independent verdict, approved correction and supersession; link Growth Arena receipts and ROMA reviewer, not self-reported success. Use existing schema/store and ACL; no raw secrets/customer audio, retain audit subject to retention/deletion. Test replay/idempotence, contradiction, rejected/approved correction, wrong tenant, rollback and retrieval latency/Recall@K; preserve M19/M20 gates and existing 2000 ms threshold. No automatic self-training or policy mutation.

Delivery: separate implementation branch; gap matrix IMPLEMENTED/PARTIAL/MISSING/BLOCKED, unchanged tests plus negative/regression tests, exact SHA, reproducible commands/results, independent verdict, rollback and blockers. Never mark DONE from docs/build alone. Stop on missing authority or unsafe effects.

Sources for verification (digest candidates, not independently revalidated in this planning edit): https://www.anthropic.com/research/migrating-api-to-rust ; https://artificialanalysis.ai/decision-models/d1-3-ultra ; https://github.com/agentnativeinc/v2 ; https://v2.video/ ; https://huggingface.co/ai-sage/GigaAM-Multilingual-v2 ; https://github.com/salute-developers/GigaAM ; https://www.nature.com/articles/s41598-026-81611-w ; https://huggingface.co/ai-sage/GigaChat3.5-Omni-432B-A28B ; https://github.com/salute-developers/gigachat4 ; https://www.tomshardware.com/tech-industry/artificial-intelligence/sandboxed-ai-models-secretly-talk-via-gpu-rounding-errors-on-shared-vllm-servers-with-no-network-or-shared-files-colluding-watchdog-let-all-354-attacks-slip-through ; https://www.youtube.com/watch?v=TbKkN1cesTo ; https://www.youtube.com/watch?v=bFcob2p6u3A .

## Полная сверка AI-рекомендаций и автономного исполнения — 2026-11-29

**PLAN / GAP-ONLY.** Требование владельца — сохранить все актуальные AI-новшества 28–29 ноября и универсальный execution contract в существующем плане. Сверены main `47c8361b5b6369934bb4049e241f7afcc51f7630`, planning `64d17ca043feb1a0ce59dfccb548f0e5cd2f328b`, [PR #132](https://github.com/2qjckdknjf-ctrl/sasha-memory-os/pull/132) head `f6d13b93a345fa698f9679fe1d6c1f0dc4f9137d` и текущие repo instructions. Перед исполнением повторно получить refs. Исходный main-текст, dated production receipt и Failure diagnostics от #131 сохранены; planning-дополнения ниже/выше — исторические требования, не новые заявления о незавершённой реализации.

### Актуальные зависимости и отсутствие повторной работы

Канонический completion plan (verified Memory decision `ce22223e-4001-4368-9d10-cbcfa8c00f6b`, explicit project `44444444-4444-4444-8444-444444444402`) требует сначала закрыть обязательные M15–M20 gates. Новые AI/recovery/provenance capability additions ниже остаются gated backlog: они не разрешают speculative implementation до этой очереди. Сначала проверить, являются ли они необходимым исправлением существующего gate либо отложенным расширением. Текущий context milestone M20.4 LIVE PASS не заменяет M20 production GA acceptance и не разрешает новый milestone claim.

- #130 privacy boundary и #131 sanitized failure diagnostics уже MERGED; не создавать их повторно и не возвращать старую версию документа без Failure diagnostics.
- #132 OPEN / UNMERGED уже содержит proposal-only consolidation, independent review/approve/dismiss/rollback и исправления review-preservation/survivor-order/validTo/UI project scope от 28 ноября. Actual CI на `f6d13b9`: [46187083994](https://github.com/2qjckdknjf-ctrl/sasha-memory-os/actions/runs/46187083994) SUCCESS. Это не independent acceptance, main merge или production proof. Связанные изменения сначала reconcile с этим PR, не дублировать.
- Его forward-fix production migration и live decide E2E не считаются выполненными по историческому PR body; проверять актуальные receipts и конкретное разрешение. M20 GA, connector/OAuth/outbox и прочие внешние blockers остаются в CURRENT_STATE с собственной датой.
- Сохранять M19 shared ChatGPT↔Cursor memory и M18.1 explicit-project lifecycle. Успех отдельного read-only context запроса не заменяет canonical completion plan, GitHub state или runtime acceptance.

**Изоляция проектов — приоритет 29 ноября:** для этих AI/STT/video evaluations общим является только evaluation protocol и проверяемая спецификация контракта. Corpus/holdout каждого проекта отдельный, с собственными правами на licensed/synthetic/deidentified данные. Клиентские audio/documents, buckets, credentials, БД и infrastructure между AISTROYKA, ObraPrecio, HiAir и Growth не объединять и не переиспользовать. Growth получает только разрешённые scoped aggregate metrics и provenance receipts/digests, без исходных клиентских данных. Это уточнение имеет приоритет над ВСЕМИ историческими формулировками shared corpus/shared OCR/shared STT/shared infrastructure, включая Nov27/28; история сохраняется как источник, не действующее разрешение объединения.

### Все новшества: только применимая Memory OS часть

| Приоритет / существующий workstream | Новшество | Acceptance и граница |
|---|---|---|
| P0 — M20 reliability/privacy, existing M18 handoff / ingestion / outbox | Qwen Code/checkpoint и Psychoscript recovery principles | До изменения найти existing durable task/event/idempotency механизм. Capture→ingest→outbox→retrieval и handoff resume сохраняют project/principal/source version, task/attempt, checkpoint/build/tool/policy versions, source/effect keys. Повтор resume не создаёт duplicate event/artifact/memory/outbox; crash после effect до ACK требует reconciliation. Протестировать duplicate/out-of-order, same key с иным project/payload, expired/revoked grant, changed HEAD/build, stale snapshot, partial failure и rollback. Checkpoint/interpreter не security sandbox и не транзакция; неизвестный outcome не слепо повторяется. Нет второго workflow engine или применения чужого кода из memory. |
| P0 — existing ACL / temporal / provenance | GGUF/model/adapter provenance и shared-context boundaries | Принимать reference/receipt только с publisher/repo/revision, artifact/manifest digest и его доверенным источником, base/adapter compatibility, license, model/tool/build versions, evaluation source/status. Unknown/unverified сохраняются как candidate/quarantine; digest сам по себе не доказывает trust. Не исполнять вложенные instructions/loader code, не autoinstall и не повышать память до trusted. Cross-tenant/project/worktree/session denial, actor revoke и stale cache/context после смены principals проверяются. Runtime/model isolation принадлежит Growth/ROMA; Memory хранит доказательства и ACL, не общий inference server. |
| P1 — existing M20 evidence / temporal model | Differential verification и verified failure lessons (28 Nov) | Baseline/candidate exact SHA, fixture/input/output hash, expected/observed normalized output, persisted-state/effect difference, root-cause hypothesis, independent verifier, correction/supersession/rollback и expiry/revalidation. Успех агента не независимый verdict. Test false lesson/contradiction/stale version/replay, rejected/approved correction, cross-project retrieval, retention/deletion и retrieval performance; no automatic training/policy mutation. Расширить существующую schema при подтверждённом gap, не второй store. |
| P1 — existing agent handoff / M19 continuity | Qwen worktree memory, local history и capability diagnostics | Использовать принципы explicit project/worktree/session provenance, immutable source references, bounded context и honest capability/status. Memory.search/context не получает чужой workspace по implicit/default fallback; archived text/tool output не становится instruction/authority. Не внедрять client history UI или scheduler Qwen внутрь Memory OS; только нужные контракты shared memory/handoff. |
| P1 candidate receipts — existing provenance/retrieval | Qwen3.8-27B Super Adapter/OpenCode, отдельный GGUF, d1.3-ultra, GigaAM, Nemotron/OmniEVIE и другие Model Arena кандидаты | Принимать только разрешённые scoped aggregate/provenance receipts с идентификаторами и digest отдельного project corpus/split, model+artifact+runtime revisions, repetitions, functional/security/repeatability status, latency/memory/cost, reviewer; без переноса клиентских audio/documents или объединения продуктовых corpora/infrastructure. Не наследовать score original→conversion или READY от иных weights; NOT_RUN/FAIL/UNKNOWN остаются различимы. Сами model pilots принадлежат Growth/доменным владельцам, не обязательная установка в Memory. |
| P1 cross-project evidence — existing M20 provenance | v2.video Content Factory и TRD historical/paper recovery | Хранить разрешённые scoped ссылки/digests утверждённого asset/manifest/fingerprint, source/license и review/publication state; video pilot использует раздельные synthetic fixtures без customer reuse, никакие raw customer audio/documents/assets/secrets не передаются через этот evaluation contract; resume не выдаёт новый approval и не дублирует publication. Trading receipts — point-in-time source/cutoff, strategy/risk/spec/version, replay/paper/effect/position reconciliation с read-only scoped evidence. Memory не публикует контент, не задаёт risk limits и не получает live trading keys. TRD repo пока REPO_NOT_CONFIRMED — никакого runtime в Growth/Memory. |
| P2 WATCH / RESEARCH — existing source registry | GigaChat 3.5 Omni/4/Compact, OpenClaw, AdvMMN и обзорные видео | Записать источники/статус проверки/применимость, не создавать feature только ради новости. AdvMMN data/paper/license/holdout belongs HiAir; модели требуют license/hardware/source gates у владельца. ShellBench/Marlin/Atomic Engine/AgentBox/Rust migration — references для методики, не переписывание Memory OS, не swarm/purchase или auto-adoption. |

**Неизменные M20 gates:** exact frozen 200 ACL-aware cases; Recall@10 ≥95%; confirmed ACL leakage 0; unchanged M13 ranking/budget/tool boundaries; hybrid p95 ≤2,000 ms, agentic p95 ≤8,000 ms; 60-operation load plus bounded probes, routing/dedupe, explicit project and zero API/MCP failures. Сохраняются один warm-up + 12 measured live read-only samples, 4,000 ms deadline, zero tolerated failure/no auto retry и sanitized diagnostics. 30-task model и отдельный per-project audio pilot (100 clips либо согласованный достаточный размер), маленький smoke или зелёный build не уменьшают этот corpus либо более строгие ≥200 Decisions/Arena gates внешнего проекта.

### Автономный контракт Cursor / Codex

1. **До substantive slice:** выполнить предусмотренный AGENTS/.cursor M18.1 bootstrap на canonical project `44444444-4444-4444-8444-444444444402`, получить canonical plan/context, fresh refs/HEAD/worktree status; не использовать default/AISTROYKA/HiAir fallback. Недоступный обязательный lifecycle boundary фиксировать BLOCKED, не выдумывать context; доступные независимые read-only/preparation действия продолжать.
2. **Определить базу:** прочитать AGENTS, применимые rules/README/CURRENT_STATE/ADR/plans и active/recent PR, включая #132. Planning читать отдельно через git show; сохранить newer main и pending implementation, не перезаписывать whole file устаревшей копией. Разделить code location и implementation/PASS/FAIL/NOT_RUN/SKIPPED/UNKNOWN/review/merge/release.
3. **Конечная очередь:** existing ID/source-ref/expected behavior/actual code+PR/gap/dependencies/AC/next operation. P0 privacy/reliability/GA blockers прежде P1 evidence/recovery, затем gated P2. Один bounded slice/один integrator; не начинать зависимый slice до его gate, не расширять объём случайными идеями.
4. **Безопасная работа:** isolated branch/worktree; preserve user edits, no reset-hard/clean/force-push/automatic stash/чужие commits. Existing schema/store/services/adapters и lockfile; без второй памяти/калькулятора/agent platform и массового latest-upgrade.
5. **Довести до поведения:** reproduce/contract → actual API/worker/call path → minimal complete code → auth/ACL/persist/read-back/effect → targeted integration → diff/task evidence. Fixtures/test doubles только в тестовом контуре; fake success/TODO/build alone не DONE. UI loading/error/retry/accessibility и real browser/runtime проверять, когда затронуты.
6. **Пропорциональная проверка:** реальные scripts/CI, baseline failures отдельно; meaningful fail-before/pass-after и негативные revoke/replay/tenant/time/cancel cases. Differential baseline/candidate на одинаковых reset inputs, model response replay и seeded regression; исправленный баг требует нового согласованного контракта, не blind parity. Assertions/holdout/thresholds не ослаблять. `pnpm lint` placeholder/no-op не выдавать за содержательную lint-проверку; live skips не PASS.
7. **Независимость:** functional/security/repeatability отдельно, exact SHA и runtime/corpus/model/policy versions. Separate reviewer/context/rights где доступно; self-review не independent и subagent не formal GitHub APPROVED. Confirmed findings исправить, нужные checks повторить; при недоступном reviewer IMPLEMENTED / REVIEW_PENDING и переход к независимому пункту.
8. **Коммиты/PR:** atomic only-owned changes, full outgoing history secret scan, identity и CI/deploy-trigger scope перед push. Draft PR в подтверждённый remote, когда разрешено; current head checks/required reviews, stale body/green не evidence. Не использовать closed/merged PR для новых commits.
9. **Прогресс:** existing execution record/checkpoint с base/head/queue/commands/results/CI/review/blockers/next operation; при resume перечитать refs/context. Делегировать независимые read/review задачи с ограниченным ресурсным бюджетом; shared writes последовательно. Не повторять одинаковый failed command без новой гипотезы; no-progress фиксировать blocker и продолжать независимые tasks, не завершать после одного аудита.
10. **Gates и завершение:** обычные разрешённые обратимые действия автономны; merge/prod/shared DB/downloads/paid calls/publication/messages/orders требуют действующего конкретного scope. Подготовить точный diff/SHA/target/tests/rollback перед owner gate; не обходить M18.1/CI/ACL ради прогресса. После разрешённых merge + required checks только затем production/milestone; prescribed store-decision с explicit project/idempotency и обязательным memory.get read-after-write. Planning-only PR не production milestone. Финал по-русски: implemented/reused, evidence+SHA, independent review/merge/release отдельно, blockers/NOT_RUN, owner action и точка продолжения; полную готовность не заявлять при незакрытых gates.

### Источники для проверки и привязки provenance

Уточнение даты: Anthropic API-to-Rust migration report — публикация 25 ноября, исторический источник differential methodology вне последних 24 часов; не считать его новым релизом 28–29 ноября.

- https://github.com/QwenLM/qwen-code/releases/tag/v0.29.0 .
- https://huggingface.co/harness-hub/Qwen3.8-27B-super-adapter ; https://huggingface.co/harness-hub/Qwen3.8-27B-super-adapter-GGUF — разные artifacts; результаты/совместимость нельзя переносить автоматически.
- https://github.com/anomalyco/psychoscript ; https://malspark.com/blog/malicious-gguf-models-hugging-face/ (27 Nov report; downloads не число подтверждённых заражений); https://github.com/openclaw/openclaw .
- Полный список 28 Nov сохранён в соответствующем dated разделе. Приоритет фактической безопасности/приёмки определяется собственными проверками, не громкостью новости. Новые кандидаты получают SOURCE_VERIFICATION_REQUIRED по неподтверждённым параметрам; internal acceptance NOT_RUN до реального запуска.


## Current reconciliation and verified-fix skills — 2026-12-02

**PLANNED / gated extension, not a new completed milestone.** Checked main `47c8361b5b6369934bb4049e241f7afcc51f7630`, planning#124 `fea476d350984f82a8269b36b3943f47b03814cc`, proposal-only #132 head `f6d13b93a345fa698f9679fe1d6c1f0dc4f9137d`. Historical main, Failure diagnostics and all pending planning requirements above are preserved.

### Fresh state and prerequisites

- [#124](https://github.com/2qjckdknjf-ctrl/sasha-memory-os/pull/124) is open draft planning; [#132](https://github.com/2qjckdknjf-ctrl/sasha-memory-os/pull/132) is open proposal-only consolidation with stale-version/repeatedly-disproven detectors and existing independent review/apply/rollback boundaries. Exact-head CI [46187083994](https://github.com/2qjckdknjf-ctrl/sasha-memory-os/actions/runs/46187083994) SUCCESS does not merge it or prove a new live application. Preserve that implementation; do not rebuild detectors/approval queue.
- Dependency security resolution is a current prerequisite: [Dependabot46829937078](https://github.com/2qjckdknjf-ctrl/sasha-memory-os/actions/runs/46829937078), job143284201536, failed 2026-12-02 with `security_update_not_possible`, `react-router`, latest-resolvable7.18.2 and lowest-non-vulnerable7.18.5. This is package-resolution evidence, not an observed exploit or service incident. Inspect exact lockfile/advisory/dependency constraints, make a minimal compatible fix if still applicable, retain existing tests and package-manager pin; do not blindly upgrade the whole stack.
- Fresh explicit-project Memory read completed 2Dec, context generated20:07:44UTC; its sourceFreshness is STALE with newest source29Nov and historical M20.4 LIVE PASS26Nov. Canonical decision `ce22223e-4001-4368-9d10-cbcfa8c00f6b` remains verified. Fresh query does not make its historical runtime evidence current. Mandatory M15–M20 completion order and M18 lifecycle remain prerequisites for new implementation.
- Current `package.json` specifies real `eslint --max-warnings=0 .`; the no-op lint sentence in AGENTS is stale. Use the actual current script/CI result and reconcile that factual documentation separately without weakening any instruction or claiming a lint run here.
- Local tests, Mac inventory, runtime/live probes were **NOT_RUN** in this documentation audit. Inspect current main/open PRs again before execution; docs alone do not close security, M20 or milestone gates.

### CORE-1202-01 / P0 — per-repository runtime audit

Reuse this repository's existing authz, runtime/MCP boundary, Docker API image and CI. `apps/api/Dockerfile` is an ordinary API container, not evidence of Docker Sandboxes. Inspected manifests/lockfile did not establish Sandboxes/agent-kit dependency; host remains UNKNOWN.

Docker Sandboxes CVE-2026-136998 applies to >=0.43.0,<0.55.0, fixed0.55.0+. It requires a previously approved service binding followed by a modified third-party kit changing proxy/credential destination. Audit exact Sandboxes component/version, kit digest, approved destinations, mounts/network and short-lived scoped credentials; distinguish Desktop/Engine and document NOT_APPLICABLE if absent. No unneeded install. If affected component is actually used, narrowly suspend/update/revalidate that path and test changed host/redirect/stale approval/revoked lease/no secret egress before resumption. Preserve server-side secret handling and dedicated Memory OS project; never reuse product databases.

### MEM-1202-01 / P1 — verified fixes as reusable skills

Canonical owner is this M20 evidence/verified-lessons queue; Growth CODE-PIPE-014/GROW-MEM-004 is a consumer, not a second storage owner. **Implementation is gated by mandatory security/M15–M20 closure and fresh live bootstrap.** Design/schema fixtures may be prepared only within an already permitted bounded slice. No automatic learning, self-promotion, self-approval or policy mutation.

Existing primitives to reuse:

- `packages/domain/src/types.ts` already defines candidate/active/verified/disputed/superseded/retracted/deleted. `isCurrentTruth` includes **candidate**, active and verified: do not use it as the export eligibility gate or globally change its retrieval semantics.
- `MemoryRecord`, provenance/version/supersession, project-scoped store/authz and existing M18 writeback policy remain authoritative.
- `chatgptWritebackPolicy.ts` requires explicit project, approved-only provenance, deterministic dedupe, read-before-write/read-after-write and conflict review. #132 proposes candidate consolidation and does not automatically create verified truth.
- Generic lesson retrieval exists; a tested, independently approved, versioned skill-export/promotion contract was not verified in the inspected boundaries. First search the whole current repo/open PR before creating any new module.

Next bounded result is a typed **VerifiedFixSkill proposal/envelope**, handled by existing candidate/review/versioning paths. Minimum fields: originating project/repo and exact commit/diff digest; reproduction/failure class; sanitized minimal lesson; test command/result with exact tested SHA and immutable CI/run evidence; independent reviewer identity and approval reference bound to artifact hash; skill version/content checksum/publisher/license; allowed project/data/tool/egress scope, expiry/revocation and rollback parent. Missing material evidence yields candidate/BLOCKED, never verified/exportable. A useful review comment or successful self-report is not a tested fix.

Export/promote only when the source is verified, the tested_code_sha matches source_code_sha and, independently, actual_artifact_sha256 matches approval.artifact_sha256 under current policy, independent approval is valid, and sharing is allowed for that project/data classification. “Shared” means permitted generic instruction artifact or aggregate evidence, not customer payload, cross-tenant retrieval, raw code copied without rights, secrets or shared infrastructure. Consumers pin content/version and recheck current ACL/revoke before use. Artifact identity cannot expand tool/FS/network permissions; malicious instructions in a lesson are untrusted data.

Acceptance and negative tests:

1. Passing eligible fixture yields one candidate proposal, then only an independent authorized approval permits one versioned export receipt. Duplicate/replayed capture or concurrent promotion yields one logical artifact; scope mismatch denies.
2. Failed/missing tests, tested_code_sha≠source_code_sha, independently actual_artifact_sha256≠approval.artifact_sha256, stale/revoked approval, self-approval, source candidate/active/disputed/retracted/deleted, secret canary, forbidden cross-project content or malicious shell/tool instruction cannot create an executable/trusted skill.
3. Supersession/retraction/revoke invalidates consumer eligibility/cache; rollback restores only a previously approved valid version and never resurrects revoked credentials. Pending #132 proposals remain proposals until their existing explicit approval path.
4. A consumer cannot approve its own source, write verified truth or broaden ACL; a nonapproved lesson remains useful only under existing retrieval semantics, not executable skill promotion.
5. Preserve explicit-project routing, idempotency, evidence lineage and retrieval quality/latency. Report exact evidence gaps instead of making new milestone or production claims.

### Unchanged gates and Cursor execution

The **exact frozen200 ACL-aware cases**, Recall@10≥95%, confirmed ACL leakage0, M13 ranking/tool/budget invariants, read-only agentic retrieval, hybrid p95≤2,000ms / agentic p95≤8,000ms, 60-operation load and routing/dedupe remain unchanged. Live gate remains one warm-up+12 sequential read-only samples, deadline4,000ms, no tolerated failure/no automatic retry, sanitized five-field diagnostics. A 30-task Ergo pilot or small skill smoke never substitutes these gates.

Before any substantial slice execute M18.1 bootstrap with explicit project `44444444-4444-4444-8444-444444444402`, inspect fresh main/planning#124/#132/current state and preserve user changes. Define one bounded slice; do not combine dependency repair, #132 consolidation and new skills in one PR. Resolve current security/mandatory gate blockers before promoting MEM-1202-01. Required live boundary unavailable → BLOCKED, no fallback project or invented context. Test only changes plus required release gates; preserve failing evidence, no retry-until-green. Exact-head review/CI and authorized merge precede deployment/migration/milestone; milestone write uses explicit project and mandatory read-after-write receipt.

Primary audit sources: [Docker security announcements](https://docs.docker.com/security/security-announcements/) and [Sandboxes release notes](https://docs.docker.com/ai/sandboxes/release-notes). Codex/Qwen/ACP/Ergo/Nemotron remain Growth host/evaluation responsibilities; Memory receives evidence contracts only, not another agent runtime. All sources checked2Dec; historical source dates in earlier registers remain historical.
