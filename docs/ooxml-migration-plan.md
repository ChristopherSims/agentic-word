# Lexicon OOXML Backend Migration Plan

Date: 2026-10-09

Status: Bounded seven-track native integration validated on `omxl-migration`; migration closure and interoperability/release completion remain open

The current snapshot includes immutable packages, stable source-bound canonical
identities, exact prepared-target approval/acknowledgement and durable native
publication/recovery. Bounded styles/themes/list overrides, rich story fields,
tables/notes/inline drawings, spanning annotations and measured unequal-column
pagination are integrated. Seven-track additions include main-owned measured
field verification, source-bound rich stories, supplemental theme script fonts
and transforms, modern comment linkage, standalone anchored publication
adapters, anchor/font evidence and isolated display analytics. Final validation:
all four types, build, 1887 tests in 229 files with bounded test concurrency,
54 native approval/restore checks, real-editor recovery, seven native PDF/layout
fixtures and MCP smoke. Drawing recovery evidence and remaining integration
limits are recorded in the compatibility matrix.

See `ooxml-compatibility-matrix.md` for current contracts, evidence and refusals.
The phases below retain the broader target and acceptance gates, not a claim that
every item is complete. Word/font/printer parity, chapter composite layout,
resolved rich-story preview, reachable anchored controls/native lifecycle,
note restart layout, broader unsupported structures, performance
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
