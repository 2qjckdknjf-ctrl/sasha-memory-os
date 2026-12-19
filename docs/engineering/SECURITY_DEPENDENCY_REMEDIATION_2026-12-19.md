# Dependency security remediation — 2026-12-19

## Outcome

`pnpm audit` reports zero known vulnerabilities across the workspace. CI still
fails for any advisory at `moderate` severity or above.

## Changes

- Upgraded `vite` to `8.2.6` (`GHSA-p4f5-76q4-ffq7`).
- Upgraded `react-router-dom` to `7.18.8`, which resolves `react-router@7.18.8`
  (`GHSA-2rq8-3rm6-2w8f`, `GHSA-qhgm-jj2j-75wj`, `GHSA-x8j4-g9rr-8j87`,
  `GHSA-7m2v-44vx-v55w`, `GHSA-8wpx-2pj4-ggvx`, `GHSA-mjj8-rxh9-q8f5`).
- Overrode `cross-spawn` to `7.1.2` (`GHSA-ghv9-86vm-4v8m`,
  `GHSA-m6qr-m48x-3xhh`, `GHSA-w3gc-668g-rf8f`).
- Overrode `semver` 7.x below `7.8.6` to `7.8.6` (`GHSA-rfgr-cjwv-66j6`).
- Overrode `minimatch` 11.0.6–11.0.9 to `11.0.18` (`GHSA-3924-r96c-gp9w`).
- Overrode ExcelJS transitive `unzipper` to `0.12.5` (`GHSA-2756-j7rr-9464`).
  Google Drive sheet parsing uses `workbook.xlsx.load` / JSZip, not
  `unzipper.Extract`.
- Overrode `glob` to `14.0.9` (`GHSA-c6wh-w8c3-cv3g`). No patched `glob@7`
  release exists; `14.0.9` keeps a CommonJS `require('glob').sync` surface used
  by `archiver-utils`.

## Verification

- `pnpm audit --audit-level=moderate`
- `pnpm typecheck`, `pnpm lint`, `pnpm test`
- Google Drive connector tests, including ExcelJS workbook round-trip
