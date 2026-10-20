# OOXML layout and performance workstreams

Date: 2026-10-16

Status: Bounded implementation validated at **2369 tests / 262 files**, five
TypeScript targets, production build and native lifecycle checks. This is not a migration,
Word-layout-parity or release-completion claim.

## Separate implementation tracks

| Track | Scope | Required evidence |
| --- | --- | --- |
| Typing | Reduce redundant work for large-document edits without weakening transaction persistence | Real keyboard-to-paint distributions and long-task counts on repeatable small/large HTML and native DOCX fixtures; semantic and recovery regressions |
| Complex pagination | Fix bounded section, column, table or note layout gaps identified from current code | Deterministic regression cases plus real browser geometry/content coverage; canonical snapshots remain unchanged |
| Font and print comparison | Strengthen machine-checkable font, PDF and reference comparison evidence | Extracted PDF text and physical geometry, explicit font availability/substitution evidence, independently identified reference and printer status |

The tracks have separate source ownership. The integration owner coordinates
production builds, SQLite ABI changes, combined regression, native safety
checks and final documentation.

## Acceptance rules

- Performance improvements must retain every authoritative document-changing
  transaction and its ordered recovery record. Deferring display-only work
  must not delay save, tab-switch or recovery authority.
- Report fixture size, key count/cadence, run environment, latency percentiles
  and tasks exceeding 50 ms. Record remaining long tasks and noisy results;
  do not infer universal responsiveness from one local run.
- Pagination must not duplicate or omit content, add artificial canonical page
  breaks, or silently accept unsupported geometry. Record limitations and
  refusal cases separately from successful layout coverage.
- Compare controlled PDF text and page/word geometry, not PDF binary equality.
  Browser/PDF self-consistency is not independent Word interoperability proof.
- A font availability probe is not proof of complete glyph coverage or matching
  font metrics. Record substituted/missing/uncertain fonts explicitly.
- Optional LibreOffice or Microsoft Word outputs are development references,
  never application runtime dependencies. Report unavailable reference readers.
- No physical or virtual printer jobs are authorized by this workstream.
  Printer enumeration may be read-only. Actual spool/output comparison remains
  blocked until the user authorizes an exact controlled job.
- Normal editor-test teardown must issue close, explicitly choose Don't Save
  when the unsaved-changes dialog appears, and wait for exit. A timeout is a
  failed close, not successful cleanup. Deliberate abrupt termination remains
  limited to explicitly labeled crash/recovery tests.
- Preserve existing tracked and untracked work. Do not commit, reset, restore,
  rewrite history or publish changes as part of integration.

## Final integration record

### Font/PDF comparison track

- Focused validation: 27 tests across font and comparison evidence validators,
  web/test TypeScript configurations, script and generated-harness syntax pass.
- Actual comparison command:
  `node scripts/layout-native-comparison.mjs --out layout-evidence-run-601761`.
  All seven fixtures pass, including 2/2/4/7/5/2/6 physical pages respectively
  for explicit breaks, mixed sizes, columns/notes/parity, long-note continuation,
  unequal columns/notes, heading/bookmark anchors and repeated column headers.
- Font evidence separates confirmed absence/presence from an uncertain probe.
  A requested `TrackSixMissingFont` resolves to Georgia with confirmed absence
  of the requested family and measured width difference 19.96 px. Invalid or
  missing measurements never become invented zero-width differences.
- Each fixture distinguishes planned browser layout, extracted Electron PDF,
  independent reference rendering and printer-spool evidence. Persisted records
  are revalidated from disk, including physical page order, section ownership,
  page-size verdicts, unit conversions and font substitution consistency.
  Displayed page numbering may legitimately restart independently of physical
  page order.
- LibreOffice 26.8.1.1 provides reference-only token coverage for the first
  fixture. Its one-page reference is not two-page Electron pagination parity.
  Microsoft Word is not installed. Read-only printer enumeration observed five
  printers; no jobs or settings changes occurred. Printer-spool comparison
  remains blocked pending exact authorization.
- Evidence: `tmp/layout-evidence-run-601761/`, including real PDFs, per-fixture
  evidence records, `comparison-summary.json` and `report.json`.

### Complex pagination track

- Keep-with-next chains followed by a splittable table now consider the leading
  repeated headers plus first data-row group rather than the whole table.
  Oversized unplaceable groups retain an explicit limitation.
- Notes referenced in measured table rows reserve the page where that row
  starts, rather than automatically reserving the table's first page.
  `data-editor-page-note-reservations` exposes the per-page vector; the previous
  summed diagnostic remains available.
- Focused pagination tests: 57 pass. Broader layout/print-adjacent sweep:
  138 tests across nine files pass. Web/test TypeScript configurations pass.
- `node scripts/complex-pagination-smoke.mjs` passes seven real-browser checks:
  keep-next/table placement, table-row note ownership, repeated headers, merged
  row groups, oversized mid-cell splits and heterogeneous next-page sections.
  Checks cover exact tokens, unchanged canonical JSON, decoration-free serialized
  HTML, stable plans and row/cell geometry. Reverting either new fix makes its
  discriminating smoke assertion fail.
- Remaining limits: a note inside a mid-cell continuation is still attributed
  to the row's start page; vertically merged leading repeated-header rows need
  further work. The print packer's whole-next-piece keep behavior still differs
  from the display's first-row-group behavior. These browser/display proofs
  do not establish print/Word parity for that case.

### Typing track

- Avoid redundant inline-suggestion clear transactions and unchanged tracked-
  revision store writes. Reuse the already captured authoritative HTML/JSON
  snapshot for transaction recovery, with detached ownership and ordered
  fallback coverage.
- Display-only pagination now waits for 250 ms of typing idle instead of
  100 ms. Existing decorations map through edits meanwhile. A fake-timer test
  proves edits spaced 150 ms apart retain immediate transaction authority
  while display measurement waits. No authoritative transaction, journal
  record, save or tab-switch authority is coalesced.
- Actual isolated Electron benchmark: 90 requested keys at 70 ms cadence,
  on Windows 10 / Ryzen 9 3900X. Large HTML has 1248 blocks / 261009 HTML
  characters; imported native DOCX has 1202 blocks / 490895 HTML characters.
  Values below are observed baseline → rebuilt final results, in milliseconds
  except counts. Long tasks exceed 50 ms.

| Fixture / recovery setting | Keydown-to-paint p50 | p95 | Long-task count | Total long-task time |
| --- | ---: | ---: | ---: | ---: |
| Small / default | 24 → 24 | 32 → 32 | 0 → 0 | 0 → 0 |
| Large HTML / default | 32 → 24 | 40 → 40 | 3 → 1 | 961 → 301 |
| Native DOCX / default | 32 → 32 | 40 → 40 | 3 → 3 | 1151 → 725 |
| Large HTML / auto-backup | 72 → 48 | 80 → 64 | 170 → 54 | 32301 → 16079 |
| Native DOCX / auto-backup | 112 → 72 | 128 → 88 | 182 → 140 | 46476 → 21974 |

- Initial and repeat measurements before the idle-delay change were mixed,
  particularly native DOCX long-task counts. Those intermediate JSON records
  are retained, not replaced by only favorable runs. Runtime mechanism A/B
  evidence is separate from the actual rebuilt-app comparison.
- Default large-document p95 did not improve. Recovery-enabled long tasks
  remain substantial; layout, cloning, IPC and durable journaling still cost
  time. These local runs do not establish universal latency or zero long tasks.
- Auto-backup persistence is confirmed in the benchmark records, but its
  best-effort journal counter could not attach to the immutable preload
  bridge. Historical zero counters are not evidence of absent journal calls.
  The harness now reports null when attachment fails; the separate native
  safety check proves ordered rapid-edit persistence.
- Reproduce with `node scripts/typing-long-task-smoke.mjs --label <label>
  --keys 90 --delay 70 --profile --out <result.json> --compare <baseline.json>`,
  adding `--autobackup` for the ordered recovery-journal setting.
  Benchmark build timestamps remain in each JSON. The later final build changes
  only inert story-default validation; its renderer asset is unchanged.

### Test teardown and integration repair

- Normal editor-safety teardown now closes with an explicit Don't Save response
  for the application's unsaved-changes prompt and waits for exit.
  Four standalone tests cover close ordering, actual response index, unrelated
  dialog preservation and timeout failure:
  `node --test scripts/test-electron-close.test.mjs`.
- The deliberate crash-recovery step remains abrupt termination, not a normal
  close. The existing editor-pagination native harness already explicitly
  chooses Don't Save and asserts normal exit.
- The native safety gate exposed a story-authoring integration gap from the
  earlier structural-object slice: the editor's inert
  `wordObjectStructural: null` paragraph default was rejected by both main
  story renderers. They now accept only that null default. Rich reimport
  projection ignores known inert null defaults; active and forged values
  still refuse before package mutation. One regression covers both renderers.

### Final validation and evidence

- Full serial regression: **2369 tests / 262 files**, 291.15 seconds.
  `node node_modules/vitest/vitest.mjs run --maxWorkers=1 --no-file-parallelism`.
- All five TypeScript configurations pass: root, node, web, test and MCP.
  Four standalone close tests and production build pass.
- Final actual native checks: **39 editor-safety checks**, including ordered
  rapid-edit persistence, save/reopen, scoped IPC and abrupt crash recovery;
  **11 editor-pagination checks**; **seven complex-pagination browser checks**.
  Normal close succeeds with explicit Don't Save handling. Seven integrated
  PDF comparison fixtures also pass.
- Evidence archive: `tmp/layout-performance-integration-20261016-610bc925/`.
  It retains regression/native logs, build hashes, baseline/intermediate/final
  typing JSON and comparison records. Full PDF evidence remains in
  `tmp/layout-performance-comparison-integration-04b83a33/`.
- Open gates include the display/print keep-group divergence, row-start note
  approximation, vertically merged leading headers, oversized keep groups,
  unsupported geometry and unequal-column overflow. Font/glyph coverage,
  independent Word/printer parity, broader performance budgets and release/
  platform/provider/license validation remain open. No printer job was sent.
