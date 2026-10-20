# Lexicon OOXML Backend Migration Plan

Date: 2026-10-16

Status: **Migration closed 2026-10-20** at its declared supported-feature boundary —
canonical annotation expansion validated at **2550 tests / 274 files**, five TypeScript
targets, production build and native gates on `omxl-migration`; last expansion (bar body
tabs) sealed 2026-10-20 with **1258 tests / 69 files** and nine proof sets. Release
validation/installer gates are explicitly out of scope and will not be run for this
migration. Remaining interoperability limits are listed in the closure section below.

## Migration closure (2026-10-20)

The migration is closed at its declared supported-feature boundary. The phased
plan (phases 0–2 native paragraph/run authoring, styles/numbering/sections,
tables/images/notes, comments/revisions/fields, standalone pagination, lifecycle
wiring) is delivered through the bounded expansions recorded in this document
and `docs/ooxml-compatibility-matrix.md`. Release/installer/packaging gates are
out of scope by decision; they are not open migration items.

Remaining items are interoperability limits and bounded future work, not open
migration work:

1. Heavy-leader bar tabs and body-tab indents/bidi/wrapping/page-continuation.
2. Word automatic-pagination and font/printer parity (page/geometry parity
   beyond the measured column/section/notes layout already shipped).
3. Arbitrary object authoring: new/unbound paragraph structural objects,
   cross-story moves, picture/OLE structural editing, full SmartArt layouts.
4. Full style/theme inheritance adapters (full inheritance, highlighting/language
   run-property adapters).
5. Variant story placement in preview/printing; multi-section story variants.
6. Full OOXML feature parity generally — always declared per feature in the
   compatibility matrix rather than pursued beyond these bounds.

### Source-owned bar body tabs, Stage 5 complete (2026-10-20)

- Stage 5 sealed on 2026-10-20. Final namespace-aware style-bar risk
  hardening and the two added test cases validated on the current tree.
- Final checkpoint: **1258 tests / 69 files**, five type targets and build;
  native bar/decimal/default/clear **7/19/16/11**, browser
  bar/decimal/default/inherited/clear **27/24/25/14/14**, and **10** story
  checks. All nine native/browser proof sets closed normally with zero
  blocked checks; key screenshots were visually inspected.
- Sealed manifest with 250 source/build and 311 artifact hashes,
  unchanged coordinator and the archived proof roots:
  `tmp/body-bar-tab-expansion-20261019-7047a85c/feature-validated-manifest.json`.
  [Stage 5 bounds and validation](ooxml-body-bar-tab-workstreams.md).
  Heavy leaders, indents, bidi and wrapping/page continuation remain
  unstarted; Stage 4 decimal tabs remain the last sealed body-tab expansion
  for those kinds.

### Verified-system decimal body tabs (2026-10-19)

- Stage 4 complete within its approved boundary: actual Windows current-user
  regional `.`/`,` authority, independently re-proven by Main. Unknown
  profiles fail closed; document language and field `decimalSymbol` do not
  supply authority. Profile changes require reopening the document.
- Signed ASCII numbers require digits on both sides of exactly one verified
  separator. Loaded-font prefix geometry aligns its leading edge. First
  custom-target fit, known leader ink, inherited/direct/clear ownership and
  later implicit defaults remain intact. No flattened or virtual stops.
- Nested canonical run wrappers and unstyled fresh-field print typography
  are covered by regressions and real native/browser evidence.
- Final bounded checkpoint: **1232 tests / 66 files**, five type targets and
  build; native decimal 19, default 16 and clear 11; browser decimal 24,
  default 25, inherited 14 and clear 14; existing story tabs 10. All seven
  native/browser runs closed normally. Actual host-positive separator is
  dot; comma remains trusted unit-fixture evidence, not a claimed host run.
- Evidence: `tmp/body-decimal-tab-expansion-20261019-8106896f/`.
  [Bounds and findings](ooxml-body-decimal-tab-workstreams.md).
  No bar/heavy, new host/indent/bidi/wrapping semantics, PDF/physical print,
  full repository suite. (Migration closure/release excluded at that checkpoint; the migration closed 2026-10-20 with release/installer gates out of scope.)

### Captured body default intervals (2026-10-19)

- Stage 3 complete: actual linked settings supply `defaultTabStop`; absent
  settings use the standard 720-twip grid. Defaults are left/leaderless targets
  after the last active custom stop, computed from measured text advance.
  Clears remove custom targets, not a proven package interval.
- Settings/styles metadata is derived, immutable and independently re-proven
  by Main. No virtual stops enter direct formatting or native XML. A stale
  binding, ambiguous next gap or nonfitting first custom stop refuses.
- **1138 tests / 60 files**, five type targets/build, 16 native default checks,
  25 default browser checks and 49 prior native/browser/story regressions pass.
- Bounds/evidence: `docs/ooxml-body-default-tab-workstreams.md`. Standalone
  canonical-only export stays explicit-stop-only. Existing host/layout
  exclusions remain unchanged. (Migration closed 2026-10-20; release/installer gates out of scope.)

### Body clear-stop semantics (2026-10-19)

- Stage 2 complete: clears remove matching inherited targets per layer without
  consuming tabs, painting leaders, counting as targets or flattening source.
  At that checkpoint, clearing all targets refused rather than enabling
  default intervals; Stage 3 above adds separately proven default grids.
- **994 tests / 52 files**, five type targets/build, 11 native checks,
  14 clear browser checks and 24 prior inherited/story regressions pass.
- Bounds/evidence: `docs/ooxml-body-clear-tab-workstreams.md`. Later body-tab
  kinds/default intervals and existing host/layout exclusions remain outside
  this checkpoint. At this checkpoint: no migration closure or release validation had been run. (The migration closed 2026-10-20; see the plan status.)

### Style-inherited explicit body stops (2026-10-19)

- Approved first body-tab follow-up: explicit document-default and paragraph
  style-chain stops with existing left/right/center kinds and known leaders.
  Direct overrides remain direct; inherited stops must never be flattened
  into new paragraph formatting during native save.
- Native/schema, renderer/authoring and source-derived browser evidence are
  delegated separately. Fresh styled insertion and checksum/style invalidation
  are required alongside independent native source proof.
- Complete: **979 tests / 52 files**, five type targets/build, 11 native
  checks, 14 browser checks and 19 prior body/story regressions. Three final
  proof sets contain 81 artifacts bound to 218 source/build hashes.
  Bounds and evidence: `docs/ooxml-body-inherited-tab-workstreams.md`.
  Numbering, tables, notes,
  headings, multiple columns, later tab kinds/default intervals and migration
  closure/release validation remain excluded.

### Conditional story-table corners (2026-10-19)

- Selected bounded follow-up to captured table-look regions and grouped
  row/column bands: four corner regions in rectangular header/footer tables.
- Source resolution, source-bound integration and actual browser evidence are
  delegated separately. Existing property, source and margin-fit guards stay
  authoritative; new table-style authoring and merged/degenerate corner
  semantics are not implied.
- Feature validation passes **411 tests / 37 files**, five type targets and
  build, four native checks, fifteen browser checks and 37 prior story/body-tab
  checks. All six story variants, band/edge/corner precedence, exact no-op,
  body-edit package preservation and restart are proven within the bounds.
- Scope/evidence: `docs/ooxml-story-table-corners-workstreams.md`.
  At this checkpoint: no migration closure or release validation had been run. (The migration closed 2026-10-20; see the plan status.)

### Explicit body underscore tab leaders (2026-10-17)

- Selected bounded follow-up to the explicit body dot/hyphen/middle-dot
  leader work. Extend the existing source-owned left/right/center path with
  `underscore`, not new tab kinds or generalized paragraph layout.
- Native proof/export, actual-font derived paint and guarded authoring are
  delegated independently. Source identity, single-line fit, glyph budgets,
  loaded-font/baseline proof and honest refusal remain required.
- Feature validation passes **873 tests / 44 files**, five type targets,
  build, nine native checks, fifteen Chromium cases, twenty ink/box checks
  and 83 prior body/story regressions. Screenshot review exposed clipped
  underscore ink despite passing geometry; measured clip-box allowance and
  real pixel/negative-control proofs resolve it without moving the baseline.
- Scope and evidence: `docs/ooxml-body-underscore-leader-workstreams.md`.
  (Checkpoint-time scope note; the migration closed 2026-10-20 with release/installer gates out of scope.)

### Canonical rich comment review and visible annotations (2026-10-16)

- Optional canonical rich bodies make unchanged-text formatting edits real
  model changes without bypassing no-change review. Source-proven RGB color,
  half-point font size and paragraph alignment join the existing marks.
- Mixed/reversed insertion/deletion histories support independent decisions
  through depth eight. Empty pending markers remain resolvable; destructive
  ancestors cannot silently consume pending child decisions.
- Source-derived highlights, hover/focus bubbles and a separate comment column
  cover exact editable/table/preserved-label ranges. Native review owns sidebar
  replies/status changes. Rejected review keeps drafts; document/thread scoping
  prevents cross-document leakage. The column is excluded from print/layout.
- Full regression: **2550 tests / 274 files**, with a 15-second per-test limit;
  the default-limit run hit two five-second VCS timeouts. Five type targets,
  production build and four explicit-discard close tests pass.
- Native publication, formatting-only undo/redo, restart and real UI evidence
  pass: **68 combined checks / 24 cases**, 19 existing annotation checks,
  39 editor-safety checks and eight focused UI checks. Final UI regression:
  50 tests. Normal closes choose Don't Save; Electron SQLite is restored.
  Boundaries and evidence: `docs/ooxml-annotation-workstreams.md`.

### First annotation expansion checkpoint (2026-10-16)

- Three delegated tracks integrate typed rich comment creation/replies and
  text-plus-format replacement, proven deletion-inside-insertion decisions,
  and source-owned comment scopes across zero-width markers and revision edges.
- Source metadata, thread identity and unrelated package content remain pinned.
  Unsupported bodies, revision interiors and unproven histories refuse.
  At this checkpoint formatting-only replacements with unchanged plain text
  refused; the canonical no-change guard was not bypassed for package-only
  mutations. The canonical-body expansion above supersedes that limitation.
- Validation: **2456 tests / 269 files**, five type targets, production build,
  four close tests, 19 existing native annotation checks, 39 editor-safety
  checks and 29 combined checks (27 publishing, two formatting-only refusal).
  Native publication/restart cases explicitly select Don't Save on close.
- Boundaries and evidence: `docs/ooxml-annotation-workstreams.md`.

### Layout and typing performance (2026-10-16)

- Separate typing, complex-pagination and font/PDF comparison workstreams are
  integrated. Typing avoids redundant transactions/store writes/serialization;
  display pagination waits for 250 ms idle without coalescing authoritative
  edits or ordered recovery records.
- In controlled rebuilt-app auto-backup runs, large HTML keydown-to-paint p95
  improves **80 → 64 ms**, native DOCX **128 → 88 ms**. Total long-task time
  improves **32301 → 16079 ms** and **46476 → 21974 ms**, respectively.
  Default large-document p95 stays 40 ms; remaining long tasks are not solved.
- Keep-next/table layout considers the first row group; table-row notes reserve
  their row-start page. Seven browser checks and seven extracted-PDF fixtures
  pass. Font availability/substitution and four-axis comparison provenance
  distinguish browser/PDF consistency from independent reader/printer proof.
- Final validation: **2369 tests / 262 files**, five TypeScript targets,
  production build, four standalone Don't Save close tests, 39 actual
  editor-safety and 11 native pagination checks pass. Native safety also proves
  uncoalesced rapid-edit persistence and crash recovery. It exposed and prompted
  a null-only shared structural-default repair in both story renderers.
- Word is unavailable; LibreOffice provides token-only reference evidence,
  not pagination parity. No printer jobs were sent. Display/print keep-group
  divergence, row-start note approximation, merged leading headers, font
  fidelity, remaining long tasks and broader release gates remain open.
  Details: `docs/ooxml-layout-performance-workstreams.md`.
  Evidence: `tmp/layout-performance-integration-20261016-610bc925/`.

### Grouped source-owned story table bands (2026-10-16)

- Header/footer table-style projection supports inherited
  `w:tblStyleRowBandSize` and `w:tblStyleColBandSize`, bounded to **1..64**.
  Omitted values default to one; derived styles override each axis
  independently. Formatted first/last rows and columns stay excluded from
  the band sequence, and captured table-look flags still control activation.
- Namespace-checked integer values, per-style duplicate detection and
  extension-content refusal prevent guessed or partial group semantics.
  Source package bytes and canonical story snapshots remain unchanged.
  Conditional corner regions and row/table properties still refuse.
- Validation: **2333 tests / 261 files**, 31 focused tests, five TypeScript
  configurations and production build pass. Nine actual Electron checks with
  `LEXICON_STORY_TABLE_BANDS=1 node scripts/rich-story-preview-smoke.mjs`
  verify every cell in an inherited two-row/two-column 4×4 table, first-row
  precedence, restart colors, real PDF export, original-byte preservation,
  unpublished body projection and oversized-story refusal.
  The initial single-cell harness locator was narrowed for the expanded
  fixture, then the native run passed. Evidence:
  `tmp/story-table-band-evidence-20261016-b7d4303d/`.
- This extends source-owned preview, not table-style authoring or complete
  Word table/layout interoperability.

### Signed theme offsets and lossless transform staging (2026-10-16)

- Theme import, reviewed authoring, derived assets and source-owned color
  resolution accept `lumOff` and `satOff` in integer **-100000..100000**.
  Other modeled transforms remain **0..100000**. Shared per-kind validation
  keeps contracts, compilation and dialog bounds aligned. Ordered HSL
  evaluation clamps luminance and saturation after each step.
- The style dialog accepts signed offset percentages with up to three decimal
  places. Staging all eight unique transform kinds retains every entry in
  order, fixing the old five-entry truncation. Unknown kinds, duplicate kinds,
  fractional serialized values, out-of-domain values and extended source
  transforms still refuse without deleting source bytes.
- Validation: **2321 tests / 260 files**, 28 focused tests, five TypeScript
  configurations, production build and seven actual Electron checks pass.
  `LEXICON_SIGNED_THEME_OFFSETS=1 node scripts/rich-story-preview-smoke.mjs`
  proves inherited negative-offset color in preview and after restart, actual
  PDF export, full-width list text, original-byte preservation and overflow
  refusal. Reviewed compiler tests separately prove signed-transform
  publication/reopen and unchanged unrelated parts. Evidence:
  `tmp/signed-theme-offset-evidence-20261016-cfb006dc/`.
- Broader style/story semantics, drawing geometry and annotation scopes remain
  bounded future work; this does not establish full Word interoperability.

### Classic-comment resolve/reopen (2026-10-16)

- The native catalog dialog offers editable classic roots as well as captured
  modern roots for resolve/reopen. Explicit classic resolution reuses a proven
  paragraph identity or allocates one for a single-paragraph definition, then
  creates verified `commentsExtended` linkage and sets `w15:done`.
- Reopen changes the captured thread flag, preserving body, definition and
  paragraph identity. An already-open classic comment is a byte-exact no-op.
  Ambiguous multi-paragraph identity allocation, rich/read-only definitions and
  replies remain outside this control's authoring scope.
- Both sealed plan contracts allow bootstrap evidence only for a reply or an
  explicit matching resolve. Forged reopen, comment-ID and receipt-source-ID
  mismatches refuse. Publication still verifies exact source correspondence.
- Validation: **2314 tests / 260 files**, five TypeScript configurations,
  production build and 19 real Electron checks across nine cases pass.
  Classic resolve and reopen each traverse real Approve/Accept All review,
  publication and restart; the latter includes a second restart. Existing
  revision, classic reply and subtree-reanchor cases also pass. Source bytes
  remain untouched until explicit publication. Evidence:
  `tmp/annotation-status-evidence-20261016-66d18ccd/`.
- Broader annotation scopes, rich story/style semantics and arbitrary drawing
  geometry/layout remain bounded future work, (Checkpoint-time note; the migration closed 2026-10-20.)

### Post-insertion anchored reference editing (2026-10-16)

- Floating drawing controls now allow explicit bounded `relativeFrom` edits:
  horizontal page/margin/column; vertical page/margin/paragraph/line. Captured
  drawings offer “Preserve source reference” rather than guessing an unknown
  reference. Both standalone and mixed-paragraph anchored runs use the same
  compiler; authored drawings retain updated placement in derived publications.
- Reference edits preserve source opening-tag attributes and quote style,
  captured geometry, adjacent text/drawings and media. Quote-aware scanning
  prevents extension attribute text resembling `relativeFrom` or containing
  `>` from being mistaken for the actual attribute. Duplicate positions or
  reference attributes, active simple-position anchors, invalid reference
  names and unmodeled geometry refuse instead of guessing.
- Validation: **2310 tests / 260 files**, five TypeScript configurations,
  production build and script syntax pass. Nine real Electron checks cover
  insertion, save/reopen, explicit margin/line edits after restart, another
  restart with exact model equality, continued polygon/effect edits, deletion
  and continued saves. Source archive and existing media remain unchanged.
  Unit/integration checks additionally prove mixed-run isolation, undo and
  quote/extension preservation. Evidence, including edited model and native
  XML: `tmp/drawing-reference-evidence-20261016-c481e7d2/`.
- The bounded annotation pass is recorded above. Arbitrary
  anchor references, cropping/rotation and full Word layout parity remain
  outside this slice; captured geometry is still read-only.

### Theme saturation and story list expansion (2026-10-16)

- Reviewed theme authoring and source-owned style resolution support ordered
  `sat`, `satMod` and `satOff` transforms with integer values **0–100000**.
  Saturation is set/scaled/offset and clamped after each step. Shared authoring,
  derived assets and main-process resolution use the same transform domain.
- Theme element identity follows the element's actual namespace binding.
  Foreign transforms, extension attributes/content, duplicate kinds and
  percentages beyond the bounded domain remain preserved and
  refuse transform replacement rather than losing unknown bytes. Signed
  luminance/saturation offsets are now supported as recorded above.
- List-level authoring and source-owned label calculation now admit `hex`,
  `decimalFullWidth` and `decimalEnclosedCircle`. Circled counters remain
  **1–20 only**; counter overflow refuses instead of inventing a decimal label.
  Header/footer lists use the same package-owned overrides and inherited styles.
- Validation: **2303 tests / 260 files**, five TypeScript configurations and
  production build pass. Seven real Electron checks with
  `LEXICON_EXPANDED_STORY_LISTS=1 node scripts/rich-story-preview-smoke.mjs`
  verify transformed inherited color, full-width header list labels, actual PDF
  text, restart, original-byte preservation and oversized-story print refusal.
  Reviewed package mutation/reopen tests separately prove exact theme/list
  publication and unchanged unrelated parts. Evidence:
  `tmp/style-theme-list-evidence-20261016-6e820c9a/`.
- Remaining on this task: broader anchored drawings and annotations, followed
  by further style/story semantics outside these bounds. No new claim of
  Word/LibreOffice layout parity or complete header/footer authoring support.

### Fields, TOC and page/note numbering expansion (2026-10-16)

- Typed PAGE/NUMPAGES/numeric REF fields support `\* Hex`. Captured instructions
  may combine one display switch with one `MERGEFORMAT` or `CHARFORMAT`
  modifier; those modifiers do not change the derived text and remain in the
  exact source instruction. Unknown switches, numeric pictures, extra arguments,
  duplicate/conflicting formats and unmodeled REF semantics refuse verification.
- Section, layout and note projections share hexadecimal and full-width decimal
  formats plus circled decimal **1–20 only**. Out-of-domain counters refuse
  display, never fall back to ordinary decimal. Source-bound formatted PAGE and
  NUMPAGES fields project raw counters consistently into preview and PDF.
- Typed TOCs support `\w`/`\x`; entry derivation preserves tabs/line breaks
  only when requested, otherwise replaces them with spaces. Cache serialization
  preserves native `w:tab`/`w:br`, and multiline preview consumes the same
  source-owned run correspondence. Heading measurement keeps word boundaries
  across line breaks. Bookmark scope intersects paragraph XML ranges, so a
  bookmark in one table cell cannot select unrelated cells in the same table.
- Formatted NUMPAGES remains provable in chapter-numbered documents. PAGE format
  refusal is scoped to chapter-bearing sections that actually bind the captured
  story, rather than every section in the document. Main independently requires
  ordered, unique measurements for every chapter event and refuses distinct
  counters/labels on one physical page. Repeated PAGE occurrences with different
  values still cannot become one supposedly verified stored cache.
- Limits remain explicit: locale-dependent text/ordinal formats, TC/SEQ-based
  TOCs, numeric pictures, hyperlinked/otherwise structured result regions and
  format-switched chapter PAGE remain unsupported. Native body-tab paragraphs
  still stay opaque to canonical layout; `\w` cache derivation does not grant
  them a guessed page measurement or enable printing. Wider styles/themes/lists,
  header/footer authoring, anchored drawings and annotations remain later tracks.
- Validation: **2290 tests / 260 files**, all five TypeScript configurations,
  production build and smoke-script syntax pass. Three new real Electron
  checks prove hexadecimal PAGE/NUMPAGES and full-width notes, main-measured
  multiline TOC review, save/restart and exact preservation of every package
  part except the edited footer. PDF text extraction verifies the new labels
  before and after restart. All seven existing chapter/footnote/endnote
  review/history/PDF/restart checks also pass. Evidence:
  `tmp/field-numbering-evidence-20261016-171844fa/`.

### Structural inline-object authoring (2026-10-16)

- The captured-objects dialog inserts equations, literal-data bar/line/pie charts
  and bounded vertical-list SmartArt into existing native body, table-cell and
  note paragraphs. Equations/charts/SmartArt may be removed or reordered within
  their paragraph with ordinary undoable editor transactions.
- Structural compilation verifies the source baseline, preserves paragraph
  properties and captured run templates, allocates owner-local relationships,
  collision-free parts/drawing IDs and content-type overrides, then recaptures
  every run/slot from the output. Side-part batches publish atomically.
- Durable authored-to-published correspondence travels in derived publication
  state, not by mutating the editor snapshot. Repeated live saves, restart,
  last-object removal, empty paragraphs and continued editing are covered.
- Fields, revisions, markers, pictures and embedded objects cannot be removed
  or reordered by these controls. Residual body slots after last-object deletion
  carry an ignorable, namespace-qualified source marker so they remain modeled
  without reclassifying ordinary annotation-only paragraphs.
- Limits: Transitional OOXML only; existing source-bound paragraphs only;
  no cross-paragraph object movement, arbitrary SmartArt layouts or embedded
  payload editing. SmartArt has no verified local visual rendering and still
  blocks preview/print. Deletion retains unreferenced source parts rather than
  garbage-collecting content that other/unknown relationships might use.
- Validation: **2273 tests / 259 files**, including **92 focused object tests /
  six files**, all five TypeScript configurations, production build, smoke-script
  syntax and diff whitespace checks pass. Eight real Electron dialog/save/restart
  checks pass against the final build. They cover body/table/note insertion,
  repeated saves, restart/reorder, deletion/reopen, immutable-slot/media
  preservation, read-only equation controls and forged-field refusal. Relationship
  allocation reserves document-fallback IDs used by captured note objects, and
  output recapture verifies retained object provenance. Reference-reader parity
  and general SmartArt rendering remain unclaimed.

### Current six-workstream + Phase 6 editing/layout integration (2026-10-15)

- **2230 tests / 257 files** pass serially, all five TypeScript
  targets (`tsconfig.json`, `tsconfig.node.json`, `tsconfig.web.json`,
  `tsconfig.test.json`, `tsconfig.mcp.json`) and production build pass, and
  Electron SQLite ABI is restored.
- **Editing layout**: heterogeneous per-section page sheets (`bands`), equal-width
  and unequal-width (`w:col` widths/spaces, `data-editor-column-widths`,
  `data-editor-column-gaps`, `data-editor-column-offsets`) multi-column flow
  (`column-count`/`column-gap`/`column-rule` decorations),
  display-only repeated table header clone decorations
  (`div.lexicon-editor-repeat-header[data-editor-page-repeat-header]`), mid-cell
  vertical table splitting across pages (`data-editor-page-gap-kind="cell"` and
  sibling companion spacers `data-editor-page-gap-companion`), exact `reachPage`
  placement after oversized atomic objects, and multi-block `keepWithNext` chains
  (`scripts/editor-pagination-smoke.mjs`, 11/11).
- **Fonts, effects, and live-canvas notes**: live editing-canvas source-formatted
  note labels (`useCanvasNoteLabels`, `Footnotes.tsx`) and display-only ProseMirror
  inline decoration (`footnoteCustomMarkDisplay`) hiding duplicate adjacent literal
  custom-mark runs (`†`/`‡`), `word/settings.xml` + `word/footnotes.xml`
  `w:footnotePr`/`w:endnotePr` capture, `Cher`/`Cans`/`isRtlScript`/complex-script
  OpenType shaping, `Jpan`↔`Hrkt` theme alias, and `innerShadow`/`softEdge`/
  `reflection`/`blur`/`scrgbClr` linear-RGB gamma effects
  (`scripts/custom-note-mark-smoke.mjs`, 10/10).
- **Rich stories and tab layout**: default tab intervals (`w:defaultTabStop`/720
  twips), bar tabs (`w:val="bar"`), layered cleared tabs (`w:val="clear"`),
  per-line indents, alignment/RTL (`bidi`), center tab leaders, multi-line
  `<w:br/>` tab lines, soft-wrapped multi-line tab paragraphs
  (`data-word-tab-wrappable="true"`, per-line `Range.getClientRects()` geometry
  verification), and default-tab (`\t`) TOC field cache rendering
  (`scripts/rich-story-tab-layout-smoke.mjs`, 10/10;
  `scripts/rich-story-preview-smoke.mjs`, 7/7).
- **Typed fields and structured TOC**: structured TOC switches (`\n a-b`
  `omitLevels`, `\t "Style,level,…"` `styleMappings`, `\b Name` `scopeBookmark`),
  `REF` display switches (`\* Upper|Lower|FirstCap|Caps` `caseFormat` and
  `\* <numberFormat>`), and multi-entry `<w:tab/>`/`<w:br/>` TOC field caches
  round-tripping through `fields.ts` and `story-rich-authoring.ts`
  (`scripts/numbering-field-layout-smoke.mjs`, 7/7).
- **Annotations and structural revisions**: provable paragraph-mark merges
  (`paragraph-mark-delete` accept and `paragraph-mark-insert` reject),
  `w:pPrChange`-backed numbering restoration (`numberingCompoundRevision`),
  classic-comment reply bootstrap (`createCommentsExtendedPart` /
  `publishCommentsExtendedPart`), non-leaf reply subtree reanchoring, and
  compound structural histories (`scripts/annotation-structural-reply-smoke.mjs`,
  14/14 with 7 real LibreOffice PDF conversions;
  `scripts/annotation-native-electron-smoke.mjs`, 16/16 across 8 cases).
- **Equations and mixed source objects**: per-token (`equationTokens`) and
  whole-text OMML equation editing + structured MathML (`buildEquationTree`,
  `equationMathML`), chart title/series cache edits + SVG preview, SmartArt
  node-text edits (`captureDiagramNodeTexts`/`applyDiagramNodeTexts`/
  `applyDiagramDrawingTexts`), picture alt-text/extent edits + data-URI preview,
  `compileObjectParagraphParts`/`applyObjectSidePartUpdates`/
  `applyCompiledObjectBindings` wired into `word-fidelity.ts`, and
  `wordObjectRendered` print gating (`scripts/ooxml-inline-objects-smoke.mjs`,
  7/7; `scripts/word-object-edit-smoke.mjs`, 5/5).
- Retained evidence: `tmp/six-track-evidence-20261015/`. All native Electron smoke
  harnesses auto-select `"Don't Save"` on dirty close so no modal OS dialog blocks
  teardown.

### Historical five-workstream integration

- **2140 tests / 255 files** pass serially in **281.59 s**, four type targets
  and build pass, and Electron SQLite ABI is restored. Native editor/recovery,
  repeated-save/recovery, broad OOXML and MCP checks pass.
- Editable pagination adds table-row/vertical-merge groups, captured section
  bands and bounded note reservation with a visible limitation footer. It does
  not insert canonical page breaks or claim full columns/heterogeneous-sheet,
  oversized-object, repeated editing-header or cell-splitting parity.
- Rich stories add character-style chains, conditional table regions and
  measured bounded tab stops. Seven actual-app checks cover styles, a 384px
  right tab, print/PDF geometry, raster/list content, restart and overflow.
- Proven structural markers, exact section snapshots, numbering acceptance
  and grouped moves resolve within audited bounds. Captured modern replies can
  be created; only proven leaf replies may be reanchored without changing body
  or comment-definition bytes. Four actual review/publication/restart cases pass.
- Source-bound equation m:t editing works in mixed body/table/note paragraphs.
  Five native lifecycle checks prove save/restart/second edit and forged-slot
  refusal. Charts/diagrams/OLE/pictures/fields/revisions remain read-only slots;
  unrendered visible objects block preview/PDF and payloads never execute.
- Authored PAGE/NUMPAGES formats and bounded TOC omission/separators round-trip.
  Custom note marks preserve literal labels without consuming counters, with
  seven native PDF/editor checks. Styled notes stay typed; supplemental note
  fonts require source correspondence. Default-tab TOC printing still refuses;
  the passing numbering/history workflow uses captured `TOC \p " - "`.
- The combined note/field canonical-history warning is now closed by actual
  Approve/Accept All, a recorded version commit and publication/restart evidence.
  PDF UTF-8 encoding and section/note reprojection seams were also fixed.
- Evidence: `tmp/five-track-final-regression.log`,
  `tmp/five-track-evidence-20261015/`, `tmp/five-track-*.log`,
  `tmp/editor-pagination-pAw8WN/`. No new physical jobs/provider authorization,
  workspace commits/pushes, package signing/install or platform proofs.

### Historical bounded interoperability expansion (2026-10-14)

- Captured replies may form audited parent chains, including replies to replies.
  Text edits retain paragraph identity; leaf deletion removes its exact
  commentsExtended entry. Dangling/cyclic linkage grants no thread authority;
  deletion of parents with replies and reply creation/reanchoring refuse.
- Exact run/paragraph/table/row/cell property snapshots and provable paired
  plain-text moves resolve through prepared review/publication. Moves resolve
  both halves and markers atomically. Nested histories, paragraph section/mark
  carriers and ambiguous pairing refuse. Structural row/cell/paragraph-mark
  insertion/deletion plus section/numbering records are captured read-only,
  including root section changes and collision-safe revision ID reservation.
- New nested tables use bounded source-aware authoring in captured body/note
  table cells, with unique identities and explicit closing paragraphs. Note/table
  drawings, fields and revisions without proven adapters remain preserved/refused.
- Body/table paragraphs and rich stories select supplemental script fonts from
  exact source text and captured language. ASCII/high-ANSI and complex typography
  remain distinct. Unknown/ambiguous scripts and supplemental note-script rendering
  refuse. Glow/shadow use browser filters with opacity, not Word blur-kernel parity;
  unsupported visual effects refuse print projection.

Evidence: `tmp/interoperability-full-regressions-final.log`, **1939 tests / 235
files**, serial with a **30-second test timeout**, **279.53 s**; final reply-deletion
safeguards passed **101 annotation tests**, four type targets and build;
four actual Approve/Accept All, prepared publication, restart/reopen
checks in `scripts/interoperability-expansion-smoke.mjs`, retained in
`tmp/interoperability-expansion-evidence-rK5qYc/`; seven drawing lifecycle,
six rich preview/PDF and broad editor/recovery checks rerun. The existing combined
note/field canonical-version-recording warning remains unresolved. This evidence
does not establish full Word/platform/printer/provider/release closure.

The current snapshot includes immutable packages, stable source-bound canonical
identities, exact prepared-target approval/acknowledgement and durable native
publication/recovery. Bounded styles/themes/list overrides, rich story fields,
tables/notes/inline drawings, spanning annotations and measured unequal-column
pagination are integrated. Seven-track additions include main-owned measured
field verification, source-bound rich stories, supplemental theme script fonts
and transforms, modern comment linkage, standalone anchored publication
adapters, anchor/font evidence and isolated display analytics. Final validation:
all four types, build, 1919 tests in 233 files serially, six actual-app
numbering/field checks and six rich preview/PDF checks. Source-owned heading
correspondence now feeds formatted TOC columns and page-local chapter counters.
Standard footnote/endnote page/section restarts converge through measured
reference/body relabeling; synthetic endnotes retain real section ownership.
Supported PAGE/NUMPAGES project per print page without changing canonical caches.
The preceding drawing gate passed seven actual-app
anchored drawing lifecycle checks and real-editor recovery. The earlier broad
gate passed 54 native approval/restore checks, seven native PDF/layout fixtures
and MCP smoke. Floating drawing insertion/placement/wrapping/effect/delete
controls and verified reopen/deletion provenance are integrated. Main-owned
rich-story raster/style/list/base-table resolution now feeds both preview and
PDF. Exact font/image-loaded print surfaces must fit captured header/footer
margins; unsupported properties and overflow remain explicit refusals.
Drawing recovery evidence and remaining integration
limits are recorded in the compatibility matrix.

See `ooxml-compatibility-matrix.md` for current contracts, evidence and refusals.
The phases below retain the broader target and acceptance gates, not a claim that
every item is complete. Word/font/printer parity, ambiguous chapter occurrences,
conditional-table/character-style/custom-tab story layout, broader mixed drawing structures,
custom note marks/unsupported note placements, broader unsupported structures, performance
budgets, live-provider/legacy retirement and release/platform/license validation
remain open. Physical spool comparison is blocked; no printer jobs were sent.

## 1. Goal and constraints

Make OOXML the lossless formatting and DOCX publication backend while keeping
TipTap/React as the editing interface and canonical JSON as the validated
editing contract.

Requirements:

- Ship a standalone Electron application. No LibreOffice, Microsoft Word,
  document server, cloud service or runtime downloads are required by users.
- Keep Lexicon MIT-licensed. Review direct and transitive dependency licenses;
  do not introduce AGPL dependencies or require proprietary editor licenses.
- Preserve the existing workspace layout, review controls and document-scoped
  permissions, recovery, sessions, agent receipts and Git history.
- Preserve unsupported Word content rather than silently flattening it.
- Treat imported files, existing sidecars and historical revisions as user work.
- Use installed LibreOffice only as an optional development/test reference.
  Microsoft Word reference testing requires a separately available installation.

OOXML is a document format, not a page-layout engine. This migration will preserve
explicit page breaks and add native formatting authoring. It will not promise
identical automatic pagination in Word, LibreOffice and Chromium.

## 2. Current architecture and gaps

| Area | Current behavior | Migration need |
| --- | --- | --- |
| `src/main/word-fidelity.ts` | Source-preserving multi-part adapters and canonical native publication | Broader supported semantics and external interoperability proofs |
| Word source references | Stable source-bound identities, hashes and validated derived run maps | Wider structural/object correspondence without weakening exact proofs |
| Complex imported objects | Bounded semantic table/drawing/note adapters; unsupported objects stay preserved | Remaining opaque content and anchored structural geometry |
| `src/main/ooxml/canonical-export.ts` | Direct canonical native DOCX generation, rich tables/notes | Broader story/field and Word formatting parity |
| `src/main/document-store.ts` | Durable package bindings, source-pinned new-file publication and receipts | Broader crash/platform/release evidence |
| Canonical schema | Versioned style assets/story-field catalogs and rich object metadata | Additional modeled contracts; catalogs stay source-owned/read-only |
| `PrintPreview.tsx` | Measured mixed-size sections, actual columns, per-page notes and repeated headers | Trusted measured page-field updates and Word/font/printer comparison |
| Git and recovery | Exact document-scoped snapshots, original archives and recoverable publication | Wider performance/release/platform coverage |

Existing package preservation, asset validation and exclusive save behavior
remain in place until their replacements pass equivalent tests.

## 3. Target architecture

```text
TipTap editor / existing review UI
              |
    versioned canonical JSON + typed operations
              |
 main-process document coordinator
       |                     |
 validated semantic model    package store + source map
       |                     |
       +---- OOXML compiler -+
                    |
       validated candidate DOCX
                    |
   guarded publication + sidecar/history receipts
```

### Authority rules

1. Canonical JSON describes user-editable semantics. HTML and DOM layout are
   projections, never the source of formatting truth.
2. The main process owns captured package bytes, relationships, unknown XML and
   the verified mapping between canonical identities and source objects.
3. Package handles and renderer-supplied references do not grant file access.
4. A compiled candidate is bound to an exact canonical revision and source
   package hash. A stale candidate cannot be saved or replace a newer preview.
5. Source mappings are recomputed after structural compilation. Do not treat
   XML offsets or Word's optional paragraph IDs as universally stable identities.
6. Unknown constructs remain preservation-only until an adapter can prove that
   the requested edit is safe.

Canonical snapshots remain the editing/recovery authority. Compiled packages
are derived artifacts with explicit revision bindings, not a second mutable
editor state.

### Proposed module boundaries

Names below are proposed, not existing modules:

- `src/main/ooxml/package-store.ts`: immutable parts, package hashes and bindings.
- `src/main/ooxml/xml.ts`: namespace-aware bounded XML parsing and serialization.
- `src/main/ooxml/relationships.ts`: relationship/content-type validation.
- `src/main/ooxml/importer.ts`: package-to-canonical semantic import.
- `src/main/ooxml/source-map.ts`: stable identity/source-object mappings.
- `src/main/ooxml/compiler.ts`: canonical revision to validated package candidate.
- `src/main/ooxml/adapters/`: styles, paragraphs, tables, stories and annotations.
- `src/shared/ooxml-contract.ts`: versioned metadata, operation and receipt types.
- `src/renderer/utils/document-pagination.ts`: derived browser page layout.

Reuse current ZIP, asset, locking and publication utilities where suitable.
Introduce dependencies only when a measured gap justifies them.

## 4. Phased implementation

### Phase 0: Baseline and compatibility contract

- Build synthetic and redistributable fixtures for every target feature.
- Capture current no-op package bytes, semantic snapshots and refusal behavior.
- Define support levels: editable, preserved/read-only, or refused.
- Establish performance budgets for typing, compile/save, memory and package size.
- Define Transitional and Strict OOXML handling explicitly. Resolve XML names
  by namespace URI rather than assuming all Word prefixes are literally `w:`.
- Inventory licenses and font availability without redistributing restricted fonts.

**Exit gate:** checked-in feature matrix and fixtures; current safety/runtime
tests remain green. No undocumented claim of full Word compatibility.

### Phase 1: Package backend and schema migration

- Introduce immutable package parts, relationship graph and source-map bindings.
- Extend the canonical schema through explicit versioned migrations.
- Keep existing v2 sidecars and historical JSON snapshots readable.
- Validate old checksums against their original serialization before migration;
  do not silently reinterpret existing hashes or rewrite Git history.
- Rebuild source mappings only against verified captured package bytes.
- Use existing document-bound archives or permission-approved package storage
  for recovery, rather than depending on an in-memory cache.
- Missing or changed sources must trigger an explicit recovery/reopen workflow.

**Exit gate:** restart/recovery restores model plus correct package binding;
wrong-document bindings, stale sources and corrupt manifests are refused.
No-op exports retain exact original archive bytes.

### Phase 2: Native paragraph and run authoring

- Support partial-run formatting through safe run splitting and merging.
- Support combined text/format edits, paragraph insertion/deletion and ordering.
- Implement font family/size, color, highlighting, language and supported run flags.
- Implement alignment, spacing, indents, tabs, keep-with-next and widow/orphan rules.
- Resolve document defaults, style inheritance and direct formatting separately.
  Preserve unknown properties when editing known ones.
- Import/export explicit page breaks as `w:br w:type="page"` and paragraph
  page-break-before as `w:pPr/w:pageBreakBefore`.
- Distinguish explicit page breaks from section breaks and calculated page edges.
- Generate new DOCX documents directly from canonical JSON, not HTML.

**Exit gate:** formatting and structural edits survive export/reopen; explicit
page breaks precede the same following content in Lexicon and reference readers.
No blank-paragraph substitutes and no loss of unrelated properties.

### Phase 3: Styles, numbering and sections

- Model arbitrary document styles, inheritance, linked styles and themes.
- Support multi-level numbering, restarts, list overrides and continuation.
- Implement section size, margins, orientation, columns and break types.
- Move header/footer settings from independent UI state into document semantics.
- Add first-page/odd-even header/footer stories and native page-number fields.
- Define explicit handling for unsupported page geometry rather than defaulting
  to Letter paper or one-inch margins.

**Exit gate:** style/list/section fixtures remain semantically stable across
edit/export/reopen; existing controls publish changes to the actual document.

### Phase 4: Tables, images and notes

- Add editable tables, nested tables, row/cell properties and horizontal/vertical
  merges, including continuation cells and repeat-header behavior.
- Preserve table grid widths and distinguish fixed from automatic layout.
- Support inline images first, followed by anchored placement and wrapping.
- Manage media relationships, checksums, content types and unused-part references.
- Add footnote/endnote stories, references and numbering settings.
- Preserve charts, equations, SmartArt and embedded objects as explicit read-only
  objects until dedicated adapters exist.
- Do not automatically fetch externally linked assets. Embedding them requires
  separate consent and verified bytes.

**Exit gate:** relationship integrity and package-part checks pass; table merges,
image bytes/placement and note bodies survive real editor workflows.

### Phase 5: Comments, revisions, fields and citations

- Represent comments and revisions as document-owned annotations with stable
  story/range identities, including overlapping ranges.
- Map accepted/rejected edits to actual OOXML revision semantics, not visual marks.
- Preserve author/date metadata and unsupported threaded-comment extensions.
- Add field instruction/cache models for supported page, reference, TOC and
  citation fields, including simple and complex field forms.
- Field updating is explicit. Never execute DDE, macros or arbitrary instructions.
- Preserve unknown field instructions without interpreting them.
- Keep citation source/quotation evidence separate from field display or truth claims.

**Exit gate:** create/edit/delete comments, track/accept/reject revisions and
supported field/citation round trips pass. Unsupported operations remain
visible and refused rather than producing incomplete Word files.

### Phase 6: Standalone pagination and printing

- Keep automatic page boundaries outside the canonical document structure.
- Calculate pages from the actual rendered fonts, page geometry, spacing,
  explicit breaks, section rules, tables, images and notes.
- Start with continuous editing plus derived page boundaries and real preview.
- Handle paragraph/table splitting, repeated table headers and note placement
  incrementally; unsupported layout cases must produce explicit warnings.
- Replace placeholder preview pages with actual content slices.
- Use the same local layout settings for preview and Electron PDF/print output.
- Recalculate after fonts load and after edits; drop stale asynchronous results.
- Warn about substituted fonts. Do not claim Word-equivalent automatic breaks.

**Exit gate:** no duplicated or missing preview/printed content, accurate page
counts for the supported corpus, stable selection/undo and bounded reflow time.

### Phase 7: Lifecycle, history and complete tool workflows

- Wire the new backend through `DocumentStore`, preload, renderer snapshots,
  structured edits, recovery, Git snapshots and original-package archives.
- Preserve save-as protection until safe replacement has its own explicit
  authorization, expected-source hash and recovery tests.
- Record separate model/package hashes in save/export receipts.
- Use a recoverable publication journal for document plus sidecar updates.
  Two separate filesystem writes are not an atomic transaction.
- Test the actual approval and review UI for every new agent tool, not just its
  storage helper or mocked return value.

Required workflow coverage:

| Tool family | Required runtime cases |
| --- | --- |
| Citation verification | Approve/deny web access, cancellation, stale model |
| Task checkpoints | Start, restart/resume, accepted receipt advancement, replay/stale refusal |
| Planning/action coverage | Bounded windows, exact hashes, document ownership |
| Word archives | Approve/deny, exact original/baseline retention, restart |
| Word restoration | Selected destination, approval, exact restored bytes, reopen, overwrite refusal |
| New OOXML authoring | Permission approval, unchanged model before review, accept/reject, matching receipt |

Also cover foreign renderers/documents, revoked capabilities, corrupt packages,
interrupted publication and document switching during a pending operation.
Live provider tests remain restricted to Ollama Cloud.

**Exit gate:** actual compiled Electron and external MCP workflows demonstrate
permission, review, publication and recovery boundaries without fake receipts.

### Phase 8: Rollout and retirement of legacy paths

- Enable the backend behind an internal feature flag, then per-feature gates.
- Compare canonical semantic results against the old path on owned fixtures.
- Keep legacy readers available for historical documents and recovery.
- Never fall back to lossy HTML export for source-bound Word documents.
- Retire Word-facing HTML conversion only after new-document and imported-document
  cases pass. Keep HTML/Markdown support as separate formats.
- Validate packaged offline builds on Windows, then repeat on macOS and Linux.
- Publish the exact supported feature matrix and remaining interoperability limits.

**Exit gate:** clean-machine packaged app opens, edits, saves, prints and recovers
supported DOCX files without any external office installation or network access.

## 5. Security and data-integrity gates

- Bound compressed and expanded ZIP sizes, XML depth/node counts and model sizes.
- Reject path traversal, duplicate/ambiguous parts and unsafe relationship targets.
- Disable XML external entities and prevent implicit remote asset retrieval.
- Preserve macro refusal and unchanged-copy-only treatment of signed packages.
- Validate relationships, content types, references and unique object identities
  before publication.
- Keep exact-file capabilities and protected-document restrictions at every entry.
- Validate output by reimporting modeled semantics and checking untouched parts.
- Do not delete unknown parts merely because a supported operation does not use them.
- Test failures before, during and after publication; retain diagnosable interrupted
  state rather than guessing success or silently discarding user data.

## 6. Validation and definition of done

For each editable feature, require:

1. Import and inspect its canonical representation.
2. Make a real editor or reviewed agent edit.
3. Compile/export through actual main-process file permissions.
4. Reopen and compare semantic content and formatting.
5. Verify package relationships, unchanged-part bytes and model/package receipts.
6. Exercise undo, recovery, restart and Git restore.
7. Test reference rendering in LibreOffice where available, and Microsoft Word
   where available; label untested reader/platform combinations honestly.

Compare page content and geometry under controlled fonts, not arbitrary PDF
binary equality. Reference apps are testing tools, never shipping dependencies.

Run focused regressions throughout, followed by:

- All four TypeScript targets and the complete test suite.
- Production build and current-build editor, memory and MCP safety gates.
- Correct Node/Electron native ABI rebuilds before their respective checks.
- Packaged offline smoke tests and dependency/license review.

Completion means the published compatibility matrix passes. It does not mean
every possible Microsoft Word feature or identical automatic pagination.

## 7. Delivery order and effort

Deliver the smallest useful slice first: phases 0–2, including native explicit
page-break import/export and safe paragraph/run authoring. Keep broader authoring,
pagination and deployment work independently gated.

Planning estimates for one experienced engineer, including tests:

- Foundation and broader paragraph/run authoring: approximately 4–8 weeks.
- Styles, lists, sections, tables, images and notes: an additional 2–4 months.
- Comments, revisions, fields and broader layout/runtime hardening: an additional
  3–6+ months, depending on supported cases.
- A broad production-quality implementation is a roughly 6–12+ month effort,
  not a commitment to universal Word parity.

Re-estimate after the fixture baseline and first structural-edit milestone.
Do not start by replacing the whole editor or adding automatic pagination to
the canonical document tree.
