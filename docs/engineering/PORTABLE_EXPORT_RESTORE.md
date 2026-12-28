# Portable Markdown+JSON export and local restore

Status: offline synthetic proof only. This is not a production writer, hosted
restore, or privacy-export replacement.

## Existing contracts

- `GET /v1/export/memories` and MCP `memory.export` return
  `memory-os.export.memories.v1`. The local dump keeps memory id, title,
  content, status, project, recorded time and metadata. It does not emit a
  Markdown companion, source-event rows, or a restore path.
- `GET /v1/export/privacy` returns `memory-os.privacy-export.v1` for an
  owner-only, explicit-project portability bundle. It requires the Supabase
  backend and has no restore contract.
- M14/M20 restore drills recover an isolated database backup. They do not
  round-trip a portable Markdown+JSON package.

## Offline package

`packages/domain/src/portablePackage.ts` builds
`memory-os.portable-package.v1` from already loaded local records. The helper
stays off the `@memory-os/domain` barrel so browser typecheck does not pull in
Node crypto:

- JSON keeps memory ids, `sourceEventId`, project id, provenance metadata,
  `supersededBy`, source events and conflict versions.
- Markdown repeats those identifiers so a restore can reject drift.
- Export is project-scoped. Foreign-project memories, source events and
  conflicts are omitted.
- Restore is local and read-only against the package. It fails closed on
  project mismatch, Markdown/JSON id drift, provenance drift, conflicting
  version drift, or a missing source event.
- Optional local encryption uses AES-256-GCM with a caller-supplied
  passphrase. No production key is stored.

This path does not add an HTTP route, ACL grant, hosted write, or second
canonical writer. Existing `createDecision` / privacy export writers stay
unchanged.

## Acceptance

Synthetic tests in `packages/domain/src/portablePackage.test.ts` prove that a
local or encrypted package restores the same source ids, project isolation,
provenance and conflicting versions. No real private data is used.
