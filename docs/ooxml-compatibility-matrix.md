# OOXML migration compatibility matrix

Date: 2026-10-09  
Branch: `omxl-migration`  
Status: Bounded seven-track integration validated at 1887 tests / 229 files and 54 native approval/restore checks. Migration closure, full Word interoperability and release validation remain open.

This document describes actual support, not the complete target feature list.
No runtime LibreOffice, Microsoft Word, server or AGPL dependency was introduced.

| Feature | Imported Word documents | New canonical documents |
| --- | --- | --- |
| Exact unchanged original archive | Supported | Not applicable |
| Alternate/Strict Word namespace prefixes | Supported for modeled paragraphs/breaks | Transitional output |
| Package relationships | Bounded internal-target validation; external metadata never fetched | Generated native relationships validated in regressions |
| Text, bold/italic/underline/strike | Editable, including partial-run formatting | Native output |
| Direct font family/size/color/highlight/language | Source-preserving edits; palette/RGB highlight and per-script language; ASCII-family removal retains independent script fonts; unsafe extended scalar removal refuses | Native output with bounded font-family/highlight/language validation |
| Combined text and formatting | Supported native compilation | Native output |
| Paragraph insertion/deletion/order | Supported; preserved objects cannot be deleted/mutated/reordered | Native output |
| Alignment, break-before, keep-with-next | Modeled direct properties | Native output |
| Explicit standalone page break | Editable native page-break block | Native output |
| Inline text-wrapping line break | Editable native line break | Native output |
| Page breaks embedded inside a mixed-content paragraph | Preserved/read-only | Use explicit page-break blocks |
| Direct paragraph spacing/indentation/tabs/keep flags | Versioned metadata and source-preserving edits | Native output |
| Captured and Lexicon named styles | Captured references; bounded native style authoring, conflicting identifiers refuse | Native registered styles |
| Style/theme inheritance and numbering | Reviewed linked styles, supplemental script fonts and ordered tint/shade/lumMod/lumOff/alpha transforms; bounded list overrides/restarts. Unknown controlled structures refuse. Alpha is metadata only, without Unicode-script font selection or gamma-linear rendering | Headings/basic lists; captured catalogs/assets require their source |
| Tables | Bounded merged/nested tables, row height/cantSplit, cell vertical alignment/shading/noWrap and table alignment; unmodeled property metadata is preserved and refuses destructive edits; unsupported fields/drawings/continuations stay opaque | Native horizontal/vertical merges, nested tables and bounded row/cell properties |
| Images | Verified mixed inline drawing insertion/deletion/reorder; standalone authored anchored insertion/edit/reorder/removal compiler with durable provenance; bounded standalone polygons/glow/outer shadow. Mixed-paragraph polygon/effect edits refuse. Drawing controls still need reachable UI integration/native lifecycle proof | Embedded block/inline images and bounded anchored align/offset/wrapping output; advanced geometry/effects require a captured package and otherwise refuse |
| Footnotes/endnotes | Editable rich bodies, bounded table insertion/removal and new table-bearing notes; numbering/position edits and durable derived bindings; unsupported drawings/fields/revisions refuse | Native rich paragraph/table/nested-table note output within the modeled subset |
| Single-section page geometry | Native geometry edits; other section properties retained | Native geometry output; explicit Letter defaults |
| Header/footer stories | Reviewed source-bound rich styles/lists/verified existing media/rectangular tables; dormant first variants and blank suppression retained. Captured dialog preserves supported content or visibly locks/refuses. Resolved rich print preview is not wired and refuses rather than omitting content | Native default/first/even stories; not a universal rich-story/field export claim |
| Typed story fields | Main-owned isolated measured PAGE/NUMPAGES and decimal TOC page-column verification. PAGE requires a uniform label over actual selected story occurrences; continuous sections/ambiguous labels refuse. TOC caches use bounded flat label projection, not full Word TOC layout | Source-bound field adapters require the captured story package; arbitrary instructions never accepted |
| Multiple sections and story variants | Reviewed structural section plans, geometry/start parity/columns, empty-carrier drops and relationship-bound inheritance; full target prepared before review | Paragraph-owned section breaks without extra carriers; explicit geometry/story targets |
| Section page numbering | Source-bound decimal/decimalZero/Roman/Word repeated-letter labels; real numbering-derived chapter counters are validated separately, but chapter layout still refuses. Continuous note projection supports Chicago symbols; page/section note restarts refuse preview | Native start/format output and section controls; explicit decimal remains distinct from inheritance |
| Comments/revisions/complex fields/citations | Reviewed multi-block ranges, modern commentsExtended resolve/reopen with paragraph identity preservation, bounded rich endpoint insert/delete revisions; replies/moves/property/paragraph/cell revisions refuse. Complex cache/citation adapters remain bounded | Source-bound catalogs require captured package adapters; unsupported exports refuse |
| Automatic pagination/real print preview/PDF | Measured mixed-size sections, actual unequal/equal-width column slots, per-page multi-column note space, odd/even blanks, footnote continuation and trailing endnotes; opaque/unknown/approximate/non-converging layouts block printing, informational warnings do not | Local measured sheets and isolated Electron PDF; no Word pagination parity claim |
| Native tool approval/restore matrix | 54 native checks pass, including measured NUMPAGES/TOC, rich story create/update/save/reopen, theme transforms/script fonts, modern comment threads and prior approval/restore checks | Bounded operations only; unsupported structured enum values explicitly reject |
| Packaged macOS/Linux interoperability | Unverified | Unverified |

## Current seven-track integration evidence

- Four typechecks and build pass. Full suite: **1887 tests / 229 files**, **147.09 s**, using `vitest run --maxWorkers=2`: `tmp/ooxml-seven-track-full-regressions-constrained.log`. The initial unconstrained run had three persistence timeouts; isolated reruns and the complete bounded-concurrency run passed.
- Native workflow: **54 pass / 0 block / 0 fail**, `tmp/ooxml-seven-track-native-workflows.log`. Editor/recovery and MCP smoke pass; native editor startup was **1025 ms**. Seven measured PDF fixtures pass: `tmp/layout-seven-track-final-20261009/report.json`. Physical printing remains blocked, with no jobs/settings changes.
- Same 90-key/70-ms typing benchmark: small/HTML/OOXML p95 **64/120/176 → 32/32/40 ms**. Large HTML/OOXML observed long tasks **86/85 → 0/1**, with the remaining task **64 ms**. `tmp/typing-latency/track7-post-stats-isolation.json`. This is not a universal zero-long-task claim. Only display analytics are deferred; authoritative capture still runs for each transaction and ordered journals remain uncoalesced.
- Drawing worker incident: an unauthorized checkout discarded uncommitted drawing code. Original source lines were recovered from session snapshots, retained as immutable evidence, and used as the merge base. **14 protected declarations** independently compare exactly. This proves recovered source-line/declaration preservation, not original filesystem byte identity. Evidence: `tmp/advanced-image-recovery-1791572864849/retained-declaration-verification.json` and `recovery-report.md`.
- Still open: reachable anchored controls/native lifecycle proof; source-resolved rich preview; chapter numbering layout and formatted TOC; note page/section restart preview; supplemental Unicode-script resolution/gamma-linear effects; Word/printer/platform/live-provider/release parity. These gates do not establish complete migration or production readiness.

## Historical four-track integration validation

- All four typechecks, native build and **1651 tests / 195 files** pass.
  Final suite: `tmp/ooxml-expanded-final-regressions.log` (208.22 seconds).
  Types/build: `tmp/ooxml-expanded-final-types.log`, `tmp/ooxml-expanded-final-build.log`.
- Real native Approve and Accept All workflows: **46 pass, 0 missing-bridge
  blocks, 0 fail**, including theme color/font edits, list restart at zero,
  typed footer NUMPAGES authoring, explicitly manual cache refresh and spanning
  comment create/move/publication/reopen. `tmp/ooxml-expanded-final-workflows.log`.
- Expanded real-editor gates pass: inline drawing insertion, reopen, deletion
  and reordering retain exact models, captured media and original source bytes;
  row height/cantSplit and cell vertical alignment/shading/noWrap publish and
  reopen. Existing native rich-content recovery passes; document-scoped memory
  regressions are covered by the final suite.
  `tmp/ooxml-expanded-final-editor.log`.
- Six deterministic native PDF fixtures pass, including unequal columns,
  heterogeneous note reservation and repeated column headers. The repeated-header
  fixture verifies six pages, 16 exact derived headers and every body token once.
  `tmp/layout-expanded-final-20261009-121751/report.json`.
  Physical spool comparison is **blocked**; no jobs or printer-setting changes.
- MCP boundary smoke passes: `tmp/ooxml-expanded-final-mcp.log`.
- These are native integration and bounded adapter proofs, not live-provider,
  Microsoft Word, printer or release/platform parity evidence. No office runtime,
  new dependency or license change was introduced.

## Historical pagination/fidelity validation

- All four typechecks, build and **1489 tests / 181 files** pass on the final
  integrated snapshot. Evidence: `tmp/ooxml-pagination-final-regressions.log`
  (188.50 seconds) and `tmp/ooxml-pagination-final-build.log`.
- Native editor safety passes, including actual section controls and extracted
  PDF footers `xiv` and `bb` after restarts at 14 and 28. Alphabetic numbering
  follows Word's AA, BB sequence, not spreadsheet AA, AB.
  Evidence: `tmp/ooxml-pagination-final-editor.log`.
- Native approval/restore matrix: **38 pass, 0 missing-bridge blocks, 0 fail**.
  Evidence: `tmp/ooxml-pagination-final-workflows.log`.
- `tmp/layout-pagination-final-20261009-101545/report.json` verifies five
  deterministic fixtures, including a five-page unequal-column/note fixture.
  All 832 body words fall inside their actual column x-bands; every body/note
  token appears exactly once. Pages are 612×792 pt and note continuations use
  heterogeneous per-page reservations, leaving noteless pages unreserved.
- Invalid width/gap budgets, horizontal overflow and unrenderable numbering
  refuse rather than equalizing, clipping or silently substituting decimal.
  Layout Roman labels are bounded to 1..3999; alphabetic labels have a 64-character
  display budget. Zero is supported for decimal only.
- Chapter composites and unsupported native numbering stay byte-preserved;
  they block preview. Arbitrary field instructions are still never executed.
- No physical print jobs or printer/settings changes were made. Controlled
  spool comparison remains blocked; none of these checks establishes Word,
  font or printer parity.

## Historical advanced-pass validation and typing evidence

The bounded advanced pass is integrated. These checks do not establish complete
Word compatibility, printer-spool parity or release readiness.

- All four typechecks, build and **1450 tests / 177 files** pass.
  Evidence: `tmp/ooxml-advanced-final-regressions.log`.
- Native editor safety, memory/consent and MCP gates pass. Native approval/restore
  matrix: **38 pass, 0 missing-bridge blocks, 0 fail**. It exercises actual Approve,
  single acceptance/Accept All, rejection/cancellation/staleness/replay, publication
  into new files, source preservation, Git/archive restore and restart.
  Evidence: `tmp/ooxml-advanced-final-workflows.log` and
  `C:\Users\sims\AppData\Local\Temp\lexicon-ooxml-workflow-CwY4LX\matrix.json`.
- `tmp/layout-native-comparison/report.json` verifies extracted PDF content and
  physical page sizes, odd-page blanks, columns/endnotes and a seven-page long-note
  fixture with every body/note token exactly once. Multi-column note reservations
  were uniform and unequal columns blocked printing in that historical snapshot;
  the current pagination pass above removes those two limitations. Unknown
  geometry still blocks printing. No Word pagination parity is claimed.
- Printer inspection was read-only. Spool/output comparison remains **blocked**:
  no controlled silent virtual file printer is available. No physical jobs or
  printer/default/system changes were made.

- Closed Print Preview now unmounts its heavy renderer. HTML serialization is
  cached by immutable ProseMirror document identity; canonical transactions and
  recovery journals still publish each document-changing transaction.
- Editor, toolbar and tab-bar subscriptions no longer react to unrelated
  whole-store updates. Toolbar formatting and undo state use editor subscriptions.
- Isolated real-Electron event-to-paint measurements on the same large-document
  fixtures: OOXML p50 **336 → 136 ms**, p95 **400 → 152 ms**; large HTML p95
  **184 → 120 ms**; small-document p95 **64 → 56 ms**.
  Evidence: `tmp/typing-latency/before.json` and
  `tmp/typing-latency/final.json`. Large documents still produce long tasks;
  the result is an improvement, not a claim that all typing lag is eliminated.
- The rebuilt snapshot's full native editor safety smoke passes, including immediate formatting saves,
  guarded DOCX save/reopen, explicit page and mixed-section PDF extraction,
  per-transaction recovery, rapid tab switching, approval receipts, native Git
  workflows and abrupt-process rich-content recovery.
- Reopening preview intentionally starts on page 1. The native section-settings
  test selects the landscape page explicitly instead of relying on retained
  pagination state.
- The footnote panel navigates to plain/rich canonical bodies rather than editing
  a reference attribute that native export would ignore. Reference-only authoring
  remains editable. Three renderer tests and actual native note-body navigation,
  edit/save/reopen pass; the final editor safety run opened in **961 ms**.
- The first after-benchmark wrote its measurements but timed out during harness
  shutdown. Its owned Electron processes exited. The harness shutdown was fixed;
  the later `after-chrome` and `final` runs completed successfully.

Prepared targets include schema defaults before hashing and review. Annotation
plans seal raw archive hashes separately from part/catalog digests. Source-pinned
accepted candidates, main-issued nonces and monotonic sequences survive restart;
pending reviews cannot be promoted by recovery. Cancel retains accepted provenance
unless the editor verifiably reverted to the pre-change image. Ordinary unsaved
text/formatting is included in native preparation, never dropped or written to the
original source.

## Preservation and compatibility

- Source bytes are captured and hash-checked by existing main-owned file grants.
- Source objects are matched by trusted canonical block identities, rather than
  using renderer-supplied offsets as authority.
- After structural publication, the captured baseline's identity order binds
  the new package even when its legacy positional hints are stale.
- Existing v2 sidecar checksums and historical unbound page-break HTML remain
  compatible; historical files and Git revisions are not rewritten.
- Paragraph splits can inherit a captured paragraph's formatting hint, but the
  hint cannot select files or objects outside that captured source.
- Untouched package parts and opaque block XML remain preserved. Signed edits,
  macros, corrupt relationships and unbound references refuse publication.

## Remaining work

The advanced tracks, expanded four-track pass and typing fix are integrated within the bounded
contracts in the feature table. Unsupported edits still refuse; they are not
counted as supported merely because a refusal test passes.

- General Word pagination/font/printer parity and controlled spool comparison.
  Split paragraph fragments retain natural margins and may leave bounded slack.
- Trusted measured PAGE/NUMPAGES cache updates, chapter-composite/additional
  page/note formats, and independently verified TOC page numbers.
- Story style/list/image/table authoring, broader complex style/theme/list
  semantics, anchored drawing structure/polygons/general effects and annotation
  interoperability beyond supported plain endpoint/range adapters.
- Broader live-provider and legacy-retirement evidence, packaged platform/offline
  validation and a final dependency/license audit.
- Large-document typing still produces long tasks despite the measured
  improvement. Journals must not be coalesced to hide those costs.
- Release validation (signing, offline installers and platform distribution)
  remains excluded from this user-authorized pass.
See `ooxml-migration-plan.md` for their dependencies and acceptance gates.

## Historical parallel integration evidence

The following dated milestones describe earlier snapshots. Their test totals
and then-open limitations are historical; the table and advanced-pass evidence
above describe current support.

- The seven requested workstreams delivered bounded adapters. Unsupported edits
  refuse or remain preserved/read-only rather than being flattened.
- Styles/numbering source integration: **9 tests**; run-mark integration: **4**;
  captured sections: **2**; canonical multi-section authoring: **5**.
- Durable bindings: **13 tests**, including capture refusal over foreign,
  future or corrupt records without overwriting them. Historical integration:
  **5 tests**, including recovery of missing staged package bytes before open,
  with editing blocked when canonical metadata is missing.
- Pagination: **39 tests**; canonical section HTML splitting: **3**. Native
  Electron PDF output was extracted with local `pdftotext`/`pdfinfo`: exactly two
  explicit-break pages, and two mixed-section pages with verified portrait
  (612 × 792 pt) and UI-edited landscape (810 × 612 pt) sizes. These readers are
  test references, not application runtime dependencies.
- Current compiled editor safety passed (**1043 ms** first window), including
  real section settings, mixed-size PDF, header/footer edits, source copy
  preservation, native comment text, verified inline-image resize/alt edits,
  merged-cell text edits, native footnote body edits retaining note-mark runs,
  document isolation, scoped receipts and abrupt-process recovery.
- Current-build isolated memory/consent and standalone MCP safety passed.
- Final full combined serial Node gate: **1183 tests / 153 files** passed,
  with all four compiler targets, production build and current-build
  editor/memory/MCP gates passing. Log: `tmp/ooxml-final-regressions.log`.
- Derived-binding lifecycle: **5 tests** verify allocated note identities across
  multiple saves and fresh-store restarts, byte-exact caller models/model hashes,
  unchanged body/relationships, historical manifest compatibility, and refusal
  of corrupt/foreign derived data. No renderer model mutation is used.
- Shared editor/canonical image dimensions: **2 tests**, plus actual guarded
  native image resize/alt save/reopen with unchanged verified media bytes.
- No new dependency versions, license changes, commits or pushes.
- A default smoke invocation selected stale `dist` and refused its missing
  isolated-profile support. It did not provide release evidence; current-build
  validation uses `--dev`. No new package, signing or release validation is claimed.

## Initial milestone evidence

- Complete Node regression suite: **865 tests / 120 files** passed.
- Final older-sidecar formatting compatibility follow-up: **31 focused tests**
  passed, with all four compiler targets rechecked.
- All four TypeScript targets and production build passed.
- Current-build editor safety gate: **917 ms** first window. Added an actual
  editor partial-run format/paragraph insertion/page-break save and reopen
  workflow through guarded IPC; original source/header bytes stay unchanged.
- Current-build memory Electron and standalone MCP safety gates passed.
- Isolated generated source-bound Word authoring rendered successfully in the
  installed LibreOffice test reference; original archive readback and native
  Git fsck passed. This is not a full layout comparison or shipping dependency.
- No new dependency versions, license changes, Git commits or remote pushes.

Packaged/offline distribution, Microsoft Word reference renders and macOS/Linux
gates have not been run for this milestone.

## Formatting/table/preview follow-up evidence

- Full regression suite passed **874 tests / 122 files** before the final
  named-style collision guard. Its final focused style/table/sidecar/save checks
  passed **22 tests**, and all four compiler targets and production build passed.
- Current compiled editor safety passed (**1133 ms** first window), including
  actual table-cell text/italic edits, guarded DOCX save/reopen, retained table/cell
  properties and original/header bytes. Real preview navigation verifies distinct
  visible content on both sides of an explicit page break.
- Current-build memory and standalone MCP safety gates passed.
- A fresh isolated Windows unpacked package built and passed actual boot,
  preload, memory round-trip and consent checks. Existing `dist` was untouched.
  This is not offline-network denial, installer, signing or cross-platform proof.
- Printing now uses sandboxed local page fragments instead of the blocked popup
  path, waits for fonts/images and afterprint, and applies a 16 MiB layout budget.
  Native printer-dialog completion and printed/PDF page comparisons remain unverified.
- Preview layout has a 2 MiB input and 500-page budget, cancellation and a
  20-second deadline. Its current page is rendered without mounting all page
  copies. Remote images and CSS URL loads are refused.
- Legacy header/footer settings remain application preferences for documents
  without captured stories. Imported plain stories now use document-owned
  metadata and controls; mixed-section placement and variant preview remain open.

## Document-owned story milestone

- Versioned, bounded header/footer catalogs resolve checked package relationships.
  Plain paragraph/run models are editable; fields, drawings and other unsupported
  story objects stay read-only. Unsupported variants prevent printing.
- Story edits retain unrelated properties, root XML, body and other part bytes.
  Source bindings and paragraph identities cannot be reassigned. Consecutive
  publications rebind against verified current package bytes without rewriting
  captured provenance fingerprints.
- Actual settings-dialog edits, guarded save and reopen pass in the compiled
  editor. This test found TipTap child-only `setContent` dropping root metadata;
  application import, external replacement and new-document reset now replace
  content and root attributes atomically.
- Full regression suite: **879 tests / 124 files**. All four TypeScript targets
  and production build pass. Compiled editor safety passed, **888 ms** first window.
- No native printer completion, mixed-section placement,
  Word-reference or new packaged-platform claim is made by this milestone.

## Native story creation and variant follow-up

- Unbound authored stories generate native Header/Footer parts, first-page
  activation and even/odd settings without borrowing captured package authority.
- Additive single-section edits allocate collision-checked relationship IDs and
  part names, append content-type overrides, and retain existing references and
  story bytes. Removal/reordering and multi-section creation refuse publication.
  The initial milestone required a captured settings part for even variants;
  the relationship-bound settings follow-up below removes that restriction.
- The actual settings dialog creates default/first/even stories, saves/reopens,
  then adds a story to a captured package while retaining its existing story
  parts and original file. Compiled editor safety passed (**885 ms** startup).
- Full suite: **882 tests / 124 files**. The XML range tests also cover the
  processing-instruction adjacency bug discovered during additive publication.
- Variant placement in preview/printing remains unverified and printing such
  documents stays disabled. This does not close the full migration.

## Relationship-bound settings follow-up

- Even-page activation resolves the actual settings relationship, including
  nonstandard internal part paths. An unreferenced `word/settings.xml` is never
  treated as authority or overwritten.
- Missing settings are created as a new collision-checked native part with a
  relationship and content-type override. Existing story parts, orphan parts,
  unrelated settings properties and original source bytes remain unchanged.
- Package relationship/content-type prefixes and Strict Word namespaces are
  retained. External, ambiguous, missing or unsafe settings targets, duplicate
  activation flags and conflicting captured namespace aliases refuse edits.
- Full regression suite: **887 tests / 125 files**. Four TypeScript targets and
  production build pass. The actual settings dialog adds an even footer to a
  package without settings, saves/reopens and verifies new native settings plus
  unchanged existing story/original bytes. Full compiled editor safety passed
  (**917 ms** startup).
- Current-build memory/consent and standalone MCP safety gates passed; tracked
  diff whitespace checks passed. Electron native dependencies were restored
  after the Node regression run.
- Multi-section placement, native page-number fields, complex stories and
  first/even preview/printing remain open. No new office runtime is required.

## Run-property preservation follow-up

- Font, color and size changes retain unrelated property attributes. Explicit
  color changes remove conflicting theme controls; font changes replace only
  ASCII/high-ANSI families and their theme controls.
- Clearing an ASCII family retains East Asian/complex-script fonts and other
  independent `rFonts` metadata, including across a subsequent save.
- Duplicate, nonempty or namespace-conflicting properties refuse changed
  formatting. Removing an extended scalar property refuses rather than dropping
  metadata or inventing a default that changes style inheritance.
- Font-family validation is shared between native source edits and new-document
  export: nonempty strings, at most 256 characters, no invalid XML controls or
  unpaired surrogates.
- Full regression suite: **894 tests / 126 files**. Four TypeScript targets and
  production build pass. Actual editor partial-run font/size/color changes
  save/reopen while preserving script fonts, extension attributes and original
  bytes. Full compiled editor safety passed (**989 ms** startup); current memory,
  standalone MCP and tracked diff whitespace gates passed.
- Full style/theme inheritance, highlighting/language adapters and complex
  run content remain open. No claim of full migration completion.
