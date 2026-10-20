# Release validation, 2026-10-14

**Decision: release gates are not closed.** Local regression and bounded Windows
proofs pass. This is not a production-readiness, Microsoft Word parity, or
cross-platform release claim. Version remains 0.7.4.

The original release/package run predates the later editor and five/six-workstream
changes. The **2026-10-15 six-workstream source follow-up** passes **2,227 tests /
257 files**, five TypeScript configs/build and the expanded native lifecycle and
LibreOffice proofs below. The old unpacked package is still the earlier
checkpoint, not a packaged proof of these changes.

## Gate matrix

| Gate | Result | Evidence and limits |
| --- | --- | --- |
| Full regression | Passed, source follow-up | 2,227 tests in 257 files; 301.75 seconds. Five-track follow-up: 2,140/255. Original release: 1,939/235. |
| Five type checks and build | Passed, source follow-up | All five targets (`tsconfig.json`, `tsconfig.node.json`, `tsconfig.web.json`, `tsconfig.test.json`, `tsconfig.mcp.json`) clean; `npm run build` + Electron SQLite ABI restored. |
| Native repeated saves | Passed | Real Save As followed by two ordinary replacements, restart/reopen and another ordinary save. Original DOCX unchanged. |
| Native recovery | Passed, bounded | Abrupt termination restores the exact unsaved model without changing disk. Recovery has no implicit overwrite authority: reopen the verified destination, reapply the recovered model and save. |
| External sidecar corruption | Passed, refusal | After a completed publication, malformed metadata is not silently replaced from an older receipt. Only the generated fixture's exact backup is restored by the harness. This is not a mid-publication crash simulation. |
| Native interoperability | Passed, bounded | Eight actual Approve/Accept All publication/restart annotation cases (16 checks, including paragraph-mark merge, numbering restoration, classic reply bootstrap, and non-leaf subtree reanchoring) plus 14 CLI/LibreOffice checks. Per-token equation, chart, SmartArt and picture object lifecycle checks (7 CLI + 5 native UI checks). |
| Native/PDF safety | Passed, bounded | Editor pagination (9/9), custom note marks in live canvas + Print Preview + PDF (10/10), rich story tab layout (9/9) + preview/PDF (7/7), numbering/field layout (7/7), anchored drawing (7/7), and move/format interoperability (4/4) all passed. |
| LibreOffice reference | Passed, bounded | Real generated and source-authored DOCX-to-PDF workflows passed. LibreOffice is reference-only, not a runtime dependency. No universal visual comparison or Microsoft Word fidelity claim. |
| Physical printing | Passed, bounded | One generated, non-sensitive Electron/driver page sent to `HPI0BD7A9 (HP Envy 6500e series)`, copies 1, page range 0–0. User confirmed exactly one readable page with intact borders and margins. Not full application document-print parity. No further jobs authorized. |
| Windows unpacked package | Passed | Packaged resource checks, bundled Mnesis worker lifecycle and SQLite ledger probe passed. Real packaged executable repeated-save/recovery/refusal proofs passed. |
| Windows installers/signing | Open | Unpacked `Lexicon.exe` is **NotSigned**. NSIS/portable installation, uninstall, update and signed-artifact workflows were not validated. |
| macOS/Linux packages | Unavailable | Only Windows was available and authorized. No target-platform execution evidence. |
| Live Ollama Cloud approval | Blocked | Both allowed models failed before approval. Later preflight proved the copied safeStorage credential cannot decrypt in the isolated profile. Earlier HTTP 401 does not establish that the original credential is invalid. User chose to record this gate as blocked rather than authorize encryption-key metadata copying. No successful provider approval/publication claim. |
| Legacy-path retirement | Passed, bounded | Startup prewarming removed; actual built standalone MCP uses native import without Electron. Mammoth is development-only for reference fixtures. Fresh HTML-only export and the unused legacy merge API are explicitly isolated compatibility boundaries. Native broad OOXML and repeated-save/recovery checks pass. See below. |
| Dependency/license distribution | Open | Refreshed after Mammoth became development-only: 232 production npm packages and 62 bundled Python distributions; dependency-tree exit 0. Notices, binaries, assets and obligations remain open. |
| Canonical version recording | Passed, bounded | The actual combined note/field review records a version commit with no canonical snapshot warning. Strict CSSOM-only normalization rejects non-style drift. `tmp/five-track-final-numbering-field-layout-smoke.log`. |

## Source integration follow-up, 2026-10-15

- All five delegated workstreams are integrated. Four annotation cases/eight
  native checks, five object lifecycle checks, eight editing-pagination checks,
  seven rich preview/PDF checks, seven numbering/history checks and seven
  custom-mark checks pass. Editor/recovery, repeated saves, broad OOXML and MCP
  workflows pass. Retained generated reports/images/PDFs are under
  `tmp/five-track-evidence-20261015/`; logs are `tmp/five-track-*.log`.
- Rich preview/PDF proves captured character styles, conditional first-row table
  style and a measured 384px right tab stop with the same print geometry.
  Unknown/default/bar/cleared tabs and unsupported wraps/bidi/indents still refuse.
- Typed PAGE/NUMPAGES number formats and TOC omission/literal-separator switches
  round-trip. The reopened default-tab TOC cache visibly refuses unmodeled tab
  intervals; the passing end-to-end fixture uses captured `TOC \p " - "`.
  This is a bounded refusal, not full TOC/Word layout parity.
- Equation editing changes only bounded captured m:t text; charts/SmartArt/OLE,
  drawings, field/revision and marker slots are not general editable objects.
  Unrendered visible objects/slots block preview/PDF. Empty captured bookmarks,
  comment markers and line breaks do not.
- Styled note bodies retain typed paragraph metadata. Captured custom marks do
  not consume numbering counters. Native PDF text contains exactly two daggers
  of each kind (reference and note label). Export now declares UTF-8 explicitly,
  fixing previously observed mojibake.
  Editing-canvas note widgets retain navigation ordinals beside literal marks;
  this is not source-formatted live-note glyph parity.
- Source regressions found and fixed: typed-note defaults entering the physical
  body-order check; valid section rejection changing trusted root geometry; and
  PDF charset loss. Harness errors/races were fixed without relaxing authority.
- No physical print jobs, provider credential expansion, signing/install tests
  or new platform/package validation were performed in this follow-up.

## Repeated-save and recovery artifacts

`scripts/native-repeat-save-recovery-smoke.mjs` runs against the development app
or `--executable ABSOLUTE_PATH`. Final source and packaged runs each pass four
checks, retained in:

- `tmp/release-repeat-save-recovery-final.log`
- `tmp/release-packaged-repeat-save-final.log`
- `tmp/release-package-smoke.log`
- `tmp/release-package-20261014/win-unpacked/`

An exploratory post-commit sidecar-corruption assertion initially expected
promotion and failed. That setup was not an interrupted publication. The final
test explicitly verifies refusal to silently repair externally changed metadata.
Native interruption *during* destination/sidecar publication is not established
by this harness; journal recovery remains covered by the regression suite.

Other release workflows are retained in `tmp/release-*-smoke.log`, with generated
artifact directories named in each log. Physical confirmation is recorded in
`C:/Users/sims/AppData/Local/Temp/lexicon-approved-print-Xa55z8/report.json`.
Provider preflight evidence is in `tmp/release-provider-preflight.log` and
`C:/Users/sims/AppData/Local/Temp/lexicon-live-native-Hk1KIU/report.json`.
Temporary provider credential config copies were deleted; the original profile
was not modified. No encryption-key metadata was copied.

## Legacy and dependency boundaries

- `src/main/document-store.ts` uses native capture/compilation for captured
  DOCX. Its fresh-document export selects canonical export when a model exists,
  but retains `exportDocx(htmlContent)` for HTML-only snapshots.
- `src/main/docx-export.ts` still supplies that bounded HTML export. It must not
  be described as removed or substituted for captured native publication.
- `src/main/index.ts` no longer imports or prewarms Mammoth.
- `mcp-server.ts` standalone `--doc` now uses
  `src/main/standalone-document-import.ts`: native Word import followed by
  canonical HTML projection. Unsupported native packages fail closed. Standalone
  remains in-memory compatibility, not the source-authoritative live-editor route.
- Mammoth is development-only for the existing Word-authored theme fixture,
  not a production runtime importer. `docx` remains required by the native compiler.
- `src/main/ooxml-preservation.ts` explicitly separates its active package
  analyzer from the deprecated HTML round-trip merge API, which has no
  production caller. The analyzer and its source-safety checks remain intact.
- Fresh HTML-only export is labelled legacy compatibility and cannot substitute
  for captured source publication or overwrite an existing destination.
  Evidence: `tmp/history-legacy-mcp-safety-smoke.mjs.log`,
  `tmp/history-legacy-native-repeat-save-recovery-smoke.mjs.log`,
  `tmp/history-legacy-ooxml-workflow-smoke.mjs.log`. `npm ls mammoth --omit=dev`
  returns an empty production tree; the installed development fixture is retained.
- No required Office application/backend is introduced. LibreOffice smoke
  scripts are external reference tooling. Project MIT licensing does not mean
  every bundled dependency has the MIT license.
- `tmp/release-dependency-audit.json` records npm and optional bundled Python
  metadata. JSZip 3.10.1 declares `(MIT OR GPL-3.0-or-later)`; the MIT option is
  available, but license election/notices need distribution review.
- Bundled Mnesis 0.3.0 declares Apache-2.0, with LICENSE/NOTICE metadata. Its
  embedded Python runtime is present and the worker passed ping, create,
  restart, deletion and shutdown checks. This proof requires no system-Python
  installation. It does not prove all optional ingestion/provider/tokenizer
  paths work offline or cover all runtime/native-library redistribution terms.
- No AGPL requirement was identified by the inspected declared metadata.
  Metadata alone is not a complete legal, binary, native-library, font/asset
  or third-party-notice audit.

## Required closure

1. Rebuild/revalidate the Windows package with these source changes, then validate
   signed distribution/install/update behavior.
2. Complete third-party notices and packaged binary/asset license review.
3. Preserve history/legacy native regression coverage; broader OOXML rendering,
   default-tab TOC and mixed-object visual/layout completeness remain open.
4. Supply a secure, authorized live-provider credential setup and rerun real
   native approval/review/publication.
5. Obtain actual macOS/Linux environments for any corresponding release claims.
6. Obtain Microsoft Word evidence only if Word fidelity is a release requirement.
   LibreOffice reference results cannot satisfy that separate gate.
