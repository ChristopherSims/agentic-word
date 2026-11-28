# Header/footer expansion: multi-section placement

Date: 2026-10-23

## Scope and ordering

First bounded correctness stage: multi-section placement first, broader rich-story
authoring afterward. This is not a claim that all header/footer semantics or
Microsoft Word layout parity are complete.

The sections below record successive checkpoints. Later follow-ups supersede
the earlier authoring limits.

Current code already supports captured per-section story slots, same-variant
link-to-previous inheritance, default/first/even variants, source-owned rich
preview, and bounded rich-story authoring. Historical compatibility checkpoints
saying all variant preview is unavailable do not describe the current code.

## Corrected continuous-boundary behavior

`src/renderer/utils/ooxml-layout.ts` now retains **every** section mapped to a
measured page. Previously, when several continuous boundaries started on one
page, only the last pair appeared in `sectionsOnPage`.

- `lastOnPage`, the existing production policy, still selects the ending section.
- The supported `firstOnPage` planner policy selects the earliest section on the
  page, not the penultimate section when several boundaries coincide.
- First-page flags are evaluated against the selected governing section's start.
  A later continuous section must not replay the previous section's title-page
  story or its page-number restart under `firstOnPage`.
- Same-page section starts, including multiple starts on the first physical
  page, remain ordered and complete.
- No section boundaries, header/footer references, styles or source XML are
  rewritten by this display-only correction.

The measured model still records section starts at page granularity. It does
not establish exact Microsoft Word behavior for every continuous-boundary,
page-number restart or printer combination. This stage preserves the existing
ending-section production policy rather than silently changing interoperability
policy.

## Validation

- Five added regressions in `tests/renderer/ooxml-pagination.test.ts` failed
  before the correction, then passed.
- Focused integration: 217 tests / 16 files passed.
- Broader placement, note, section, story, page-field and measured-field
  regressions: **281 tests / 22 files passed**.
- All four TypeScript configurations and the production build passed.
- Native proof: `scripts/section-story-placement-smoke.mjs`.
- Final evidence: `tmp/section-story-placement-5sxxwe/report.json` records
  `passed: true` and `closedNormally: true`, with per-page screenshots and
  extracted text from a real four-page PDF.

Native evidence covers four source sections. Three continuous sections share
the first page; the final section starts on a new page and restarts displayed
numbering at four:

| Physical page | Story behavior |
| --- | --- |
| 1 | Ending-section default header, inherited default footer |
| 2, displayed 4 | Explicit first header and inherited first footer, before even selection |
| 3, displayed 5 | Inherited default header/footer |
| 4, displayed 6 | Missing even header remains blank; inherited even footer |

The built app's page navigation and actual PDF agree. Source-owned story
resolution repeats after fresh-profile restart. Preview/PDF do not change
canonical JSON; no-op Save As produces exactly the original DOCX archive.
SQLite's Node ABI was restored afterward.

The initial harness incorrectly waited for all body pages to appear in the
single-page preview DOM. That timed out; the corrected harness navigates each
page through the real UI. No product workaround or fabricated output was used.

Full repository tests were not rerun for this bounded planner change. Installer,
native-printer completion and external Word reference comparison were not tested.

## Reproduction

```powershell
node node_modules/vitest/vitest.mjs run ooxml-pagination ooxml-layout ooxml-note ooxml-section ooxml-story print-preview word-story-page measured-story note-restart --maxWorkers=2
npm run typecheck
npm run build
npm run rebuild:electron
node scripts/section-story-placement-smoke.mjs
npm run rebuild:node
```

The native harness currently uses the environment's MiKTeX `pdftotext.exe` for
page-by-page PDF text extraction. Test profiles and artifacts are isolated.

## Uniform formatted-text authoring follow-up

The rich-story dialog now permits text edits in text-only paragraphs whose
captured runs have identical, nonempty marks. It retains those marks verbatim,
including character-style references, fonts/colors, direct flags and language
slots. An unchanged text value retains the exact original run model rather than
merging adjacent runs. Mixed marks and formatted text around breaks/objects
remain locked; no range-formatting controls or unsupported-content flattening
were added.

Two integration issues surfaced during native validation:

- The editor supplies `null` for absent language slots. Round-trip comparison
  now treats only these three known null slots as omitted. Active values and
  unknown attributes still participate in correspondence, with negative tests.
- Main-process IPC exceptions use a shared error envelope. The renderer now
  reports that refusal instead of silently dropping a response without a
  domain status. Results from documents switched away during preparation still
  discard without surfacing another document's error.

Validation: **157 tests / 12 files**, all four TypeScript configurations,
production build and targeted whitespace checks passed. Native harness
`scripts/rich-story-formatted-text-smoke.mjs` uses the actual dialog and review
queue, then Save As and a fresh-profile restart. Final evidence
`tmp/rich-story-formatted-text-z4FcFV/report.json` records `passed: true` and
`closedNormally: true`. The review leaves the model unchanged until acceptance.
Saved output retains run marks, mixed-text content, the body, footer,
relationships, content types and unrelated parts; the original source is not
overwritten. Reopened preview computes 700/italic and RGB(52,86,120).

Initial native runs exposed the language-slot refusal; a regression reproduced
it before the proof correction. Subsequent harness assertions were corrected
to compare locked content independently of inert paragraph-schema nulls and
to select the innermost rendered span. Final proof uses the unmodified IPC
handlers. SQLite was restored to its Node ABI afterward. The full repository
suite, PDF export for this editing slice, external Word parity, installers and
native-printer completion were not tested.

Reproduce after building:

```powershell
npm run rebuild:electron
node scripts/rich-story-formatted-text-smoke.mjs
npm run rebuild:node
```

## Mixed-format text-run authoring follow-up

Text-only paragraphs with mixed captured marks now expose separate text-run
controls, bounded to **64 runs**. Each control retains its run's marks and
relative order. No-op submissions retain the original run model; editing one
run does not apply its marks to neighbors. Emptying a run removes only that
text; emptying every run leaves the paragraph and its identity/formatting.
Character-style references are checked against the captured catalog for every
editable run.

At this checkpoint mixed-run mode did not add/reorder runs, author ranges, or
insert images/fields. Paragraph style/list/alignment controls remained available.
Larger mixed paragraphs and marked text containing breaks/objects stayed
read-only. The inline-editing follow-up below expands that boundary.

Validation: **161 tests / 12 files**, all four TypeScript configurations,
production build and targeted whitespace checks passed. Regression coverage
includes real per-run controls, no-op identity, Unicode/XML-sensitive text,
run and whole-paragraph clearing, neighboring marks, captured character styles
and 64/65-run eligibility. Native serialization tests verify text changes and
deletions reimport without altering other package parts.

The updated `scripts/rich-story-formatted-text-smoke.mjs` uses actual dialog
controls and review acceptance, then Save As and a fresh-profile restart.
Evidence: `tmp/rich-story-formatted-text-F4ZiwC/report.json`, `passed: true`,
`closedNormally: true`. Uniform and mixed edits coexist; a 65-run paragraph
stays locked. Unaccepted reviews change neither model nor source. Reopened
mixed runs retain their distinct mark arrays and render at weights 700 and
400 respectively. Body, footer, relationships, content types and unrelated
parts remain byte-for-byte unchanged; the original source is not overwritten.
SQLite's Node ABI was restored.

An initial native fixture included a captured hard break. The main-side
candidate/reimport proof refused that source shape, and the UI surfaced the
refusal. Text-only run editing did not fix that correspondence gap; the later
inline-editing follow-up fixes ordinary marked line breaks. This checkpoint's
final positive fixture instead checks the explicit
65-run read-only boundary. Component tests retain the hard-break/object lock;
this stage makes no publication claim for those source shapes. No correspondence
guard was relaxed to make the native test pass.

The full repository suite, PDF export for this editing slice, external Word
parity, installers and native-printer completion were not tested.

## Section-specific link/unlink follow-up

Print Preview → **Section stories…** now selects a section, header/footer and
default/first/even variant. Every change uses the existing source-pinned native
mutation pipeline and requires canonical review acceptance before model changes.

- **Link to previous** removes only the selected explicit reference. A previous
  implicit blank stays blank. Other variants and activation settings stay intact.
- **Unlink from previous** gives the selected section a new independently bound
  part. Supported captured story XML and its local relationship XML are copied
  byte-for-byte, not flattened or reserialized. Relative targets remain valid
  because the copy stays in `word/`; media and other referenced assets stay shared.
  An implicitly blank variant instead receives an explicit blank story boundary.
- Following sections with absent references inherit the change up to the next
  explicit same-variant reference, as chosen for this stage. Existing explicit
  references, even references to a reused part, remain unchanged.
- **Edit selected story** targets the selected owning section rather than a
  globally ambiguous kind/variant. Inherited stories must be unlinked first.
  Source parts also used by another explicit section refuse section-specific
  content editing. The selected editor cannot switch to global story creation.
- Relinking preserves the now-unreferenced source part and all its bytes.
  Reimport refreshes section/story/field catalogs, so orphan parts do not remain
  advertised as editable current stories.

Bounds: link/unlink applies only after the first section. Captured cloning is
limited to supported rich models and top-level `word/*.xml` story parts with
verified source checksums and relationship ownership. Opaque source objects
remain read-only; no unsupported-object duplication is claimed. Shared story,
section and package budgets remain enforced. First-page/even-page activation,
geometry, page numbering and body content do not change. Existing content-edit
correspondence guards, including the hard-break refusal above, remain intact.
At this checkpoint, explicit suppression of a currently nonblank inherited
story did not have a dedicated control. The follow-up below adds one.

Validation: **198 tests / 14 files**, all four TypeScript configurations and the
production build passed. Coverage includes both story kinds, Strict namespaces,
first/even activation preservation, exact local relationship copying, reserved
part/content-type collisions, blank inheritance, opaque-story refusal, source
checksums, ownership and typed section-only requests.

`scripts/section-story-link-smoke.mjs` exercises actual controls and review
acceptance for unlink, independent formatted-text editing and relink. It saves
through native Save As and restarts with fresh profiles. Evidence:
`tmp/section-story-links-ZUoDxA/report.json`, `passed: true`,
`closedNormally: true`. Sections 2 and 3 reopen with the independently edited
header; sections 1 and 4 retain their source headers. Relinking restores the
first header in sections 1–3 without changing section 4 or deleting the copied
part. The original file, other stories and unrelated package parts remain
unchanged. SQLite's Node ABI was restored.

The first native run passed unlink/edit/save/reopen but the harness attempted
to close preview with an unwired Escape key before relinking. The final harness
uses the actual close button and completes the full lifecycle. No mutation IPC
or review handlers were mocked. Full-suite execution, PDF export for this slice,
external Word parity, installers and native-printer completion were not tested.

## Selected-section creation, suppression and shared-owner copies

The section-story dialog now exposes three additional reviewed actions:

- **New story** opens the rich-story editor with the selected section, kind and
  variant fixed. It creates a new bound part only for that section, even when
  the section currently inherits a story. It refuses to replace an existing
  explicit same-variant reference; edit that story or link it first. Legacy
  global story creation stays separate.
- **Suppress inherited story** replaces an inherited nonblank supported story
  with an explicitly bound blank part. Removing a reference would restore
  inheritance, so suppression must publish a real blank story instead.
- **Make independent copy** isolates a supported source part reused by multiple
  explicit references, including first-section and nonadjacent owners. Sharing
  checks cover all variants. Other explicit owners keep their original target
  and bytes. The isolated selected story can then be edited without changing
  those owners.

All three actions retain the chosen downstream policy: following sections with
absent same-variant references inherit the new story until the next explicit
reference. First-page/even-page activation, body content, geometry and page
numbering stay unchanged. Creating a first/even story does not activate its use;
the applicable section/settings flags still govern visibility.

Shared-part content editing remains refused until the selected reference owns
an independent part. Source copies retain the captured XML and local
relationships byte-for-byte. Cloning unsupported opaque objects, nonstandard
story-part locations and relationship rebasing remain outside scope. Existing
source parts and orphan parts are preserved, not deleted.

The native harness `scripts/section-story-authoring-smoke.mjs` covers the real
controls and review queue, first-section shared-owner isolation and editing,
selected-section creation, inherited-story suppression, native Save As and a
fresh-profile restart.

Validation: two implementation subagents handled backend/shared contracts and
renderer controls independently. The parent integration run passed **225 tests
/ 15 files**, all four TypeScript configurations and the production build.
The backend worker also passed broader story/section, pipeline and fidelity
batches; these overlap the integrated tests and are not counted as additional
unique tests. Coverage includes both story kinds, selected creation in the
first section, inactive first/even variants, explicit-blank suppression,
nonadjacent and cross-variant sharing, forged request refusal, stale source
checksums, source preservation and save/reimport.

Native evidence: `tmp/section-story-authoring-HB9D15/report.json`,
`passed: true`, `closedNormally: true`. The actual review queue changes neither
the model nor the original file before acceptance. A first-section shared part
is isolated, then edited independently. A new story in section 2 propagates to
section 3 until suppression publishes section 3's explicit blank. Fresh-profile
reopen renders the independent header, new header, blank header and unchanged
other explicit owner on pages 1–4 respectively.

Original stories, unrelated parts and source-file bytes remain unchanged.
Body XML outside managed `sectPr` stays byte-for-byte unchanged; section layout,
numbering and activation metadata stay semantically equal, and the fixture's
unmanaged `docGrid` XML stays exact. An initial harness assertion expected the
entire managed section XML to remain byte-identical apart from references. The
compiler legitimately adds an equivalent explicit portrait value/local
namespace and serializes margin attributes, so the final harness checks exact
body bytes outside sections plus semantic section equality instead.

SQLite's Node ABI was restored after native testing. No mutation IPC or review
handlers were mocked. Full repository-suite execution, PDF export for this
slice, external Word parity, installers and native-printer completion were not
tested.

## Inline/range and styled-cell editing follow-up

The captured hard-break gap had two causes: rich import discarded all other
text when a run contained a break, and story renderers dropped break marks.
Both rich and plain story output now retain line-break run properties.
Rich import walks text, tabs and ordinary breaks in source order, including
multiple breaks in one run. Transitional/Strict namespaces and alternate
prefixes are covered. Page/column/clear/foreign break payloads remain refused.

Supported paragraphs now expose:

- Editable text around protected break, field and image atoms. Atoms retain
  their order, models and bindings; these controls do not edit or move them.
- **Edit runs and ranges** for ordinary/uniform/mixed text. Inline-object
  paragraphs open in this mode automatically, bounded to **64 inline nodes**.
- Text-run insertion, removal and adjacent text-run reordering. Moving a run
  across an object is refused. Newly empty text is omitted without removing
  the paragraph or its formatting/identity.
- Explicit numeric range formatting: bold, italic, underline, strike and
  captured character styles, with property-specific clearing. Offsets count
  Unicode code points in text only, starting at zero; objects consume no offset.
  Other marks and text-style attributes are preserved.

Story table cells now preserve multiple modeled paragraphs, their identities,
paragraph styles, lists/alignment/formatting, text marks and protected inline
objects instead of flattening them into a plain string. **Edit cell paragraphs**
opens the same bounded paragraph/inline controls in a local nested dialog.
**Apply cell changes** updates only the outer draft; canonical review still
requires submitting and accepting the outer story change. Cancelling the cell
dialog discards its local edits. Nested tables and cell fields remain disabled.
This does not add cell borders/shading/spans or new table-property families.
At this checkpoint authorable tables remained automatic rectangular grids.
Fixed/percentage widths, explicit grid-column widths and row-layout properties
refused rather than silently normalizing layout. The source-layout follow-up
below expands that boundary; unknown properties still refuse.

Meaningful correspondence checks remain enforced. The comparison projection
now coalesces adjacent equal-property text nodes, matching OOXML serialization;
exact run boundaries without property changes are not durable authoring
identities. It still distinguishes text order, formatting, breaks and objects.
Opaque/unsupported content, oversized mixed/inline paragraphs and captured
empty runs carrying typing properties remain preserved/read-only.

Validation: **357 tests / 22 files**, all four TypeScript configurations,
production build and targeted whitespace checks passed. Coverage includes
Unicode/object-boundary formatting, selective clearing, source immutability,
64-node limits, actual insertion/reorder/range controls, nested cell
apply/cancel, marked/alternate-prefix/Strict breaks, empty marked runs and
unsupported table-layout refusals.

The full repository run covered **3,907 tests / 340 files**: 3,903 passed,
with four Git/VCS tests hitting the default five-second timeout. Both affected
files (**18 tests**) passed when rerun serially with a 20-second timeout.
No test/configuration changes were made to hide these timing failures.

`scripts/rich-story-inline-edit-smoke.mjs` exercises actual inline and nested
cell controls, canonical review/Accept All, native Save As and fresh-profile
reopen. Final-build evidence:
`tmp/rich-story-inline-edit-SFNsnf/report.json`, `passed: true`,
`closedNormally: true`. Local/unaccepted changes leave canonical content and
source unchanged. Protected marked breaks/fields, text order, cell paragraph
styles/alignment/marks and neighboring paragraphs survive reopen. Every
package entry except the intentionally edited header stays byte-identical;
the original file remains unchanged. The reopened preview renders the selected
range bold/italic (weight 700). SQLite's Node ABI was restored.

PDF export for this slice, external Word layout parity, installers and native
printer completion were not tested.

## Source table-layout preservation follow-up (2026-10-23)

Cell edits in supported captured header/footer tables now preserve:

- Table and cell preferred widths: fixed (`dxa`), percentage (`pct`), automatic
  and nil widths. Supported lexical values include bounded nonnegative twips,
  Word universal measures and numeric/percent-suffixed percentage values.
- Explicit grid-column widths, including partially specified rectangular grids.
- The table's fixed/autofit layout setting.
- Direct row height and auto/exact/at-least rule, cannot-split, repeat-header and
  hidden flags (including explicit false), row alignment and cell spacing.

The canonical rich table carries bounded typed `layout` data, never raw XML,
part paths or renderer-supplied source bindings. Main reimports the pinned
source independently. For tables carrying source-specific layout, it checks
table identity/order, dimensions and exact typed layout equality before
rendering, then requires candidate/reimport equality including that layout.
Dropping, changing, copying or reassigning layout refuses. New-story creation
cannot forge source layouts. Ordinary authored automatic tables retain their
existing creation/resizing behavior.

The dialog retains layout through plain and nested styled-cell edits and marks
it read-only. Rows, columns and whole-table removal are disabled for these
source-layout tables; cell paragraphs and supported table/paragraph styles
remain editable through the usual outer canonical review.

Unknown/ambiguous properties, duplicate layout properties/attributes, foreign
payloads, invalid values, mismatched grids, merged/ragged cells, row grid
offsets, nested tables and unsupported table/cell property families still
refuse. This preserves DOCX properties, not raw serialization throughout the
edited story, and does not certify Word-equivalent browser/PDF table geometry
or repeated-header pagination. New width/row-property authoring is not added.

Validation: **387 tests / 24 files**, all four TypeScript configurations,
production build and whitespace checks passed. Tests cover fixed/percentage
edits, immutable source ownership, untouched package bytes, a mixed 2×2 layout,
all supported row properties, partial grids, alternate prefixes and
Transitional/Strict namespaces, invalid/foreign/duplicate properties and real
nested-cell controls with disabled structural controls.

Native final-build evidence, both `passed: true`, `closedNormally: true`:

- `tmp/rich-story-table-layout-dxa-101EpE/report.json`
- `tmp/rich-story-table-layout-pct-OwhFxp/report.json`

Reproduce using `scripts/rich-story-inline-edit-smoke.mjs --table-layout=dxa`
and `--table-layout=pct`. Actual controls, canonical Accept All, Save As and
fresh-profile reopen retain edited cell styles/marks and exact width,
fixed/autofit, grid-column and row-property XML fragments. All other package
entries and the original source remain byte-identical; unaccepted/local edits
do not change canonical content. SQLite's Node ABI was restored.

An initial percentage smoke selected strike instead of italic via a moving
dropdown; saved XML exposed the wrong selection. The harness now uses keyboard
option selection, verifies the chosen value and asserts accepted marks before
Save As. Both final cases pass without relaxing layout or formatting checks.

The full repository suite was not rerun for this follow-up. PDF export,
external Word/printer parity and installer/release validation remain untested.

## Rich-story ranges, objects and cell properties (2026-10-23)

This follow-up expands the earlier inline and source-layout checkpoints:

- Unicode code-point ranges support color, one plain font family, half-point
  font sizes from 1–384pt and RGB highlighting, alongside the existing marks
  and captured character styles. Clearing one property preserves the others.
- Explicit node-index insertion supports PAGE, NUMPAGES and verified raster
  images already in the package. Fields cannot be inserted into cells.
  Images/fields can move one adjacent inline position, but cannot cross breaks
  or paragraph boundaries. No uploads or arbitrary field instructions are added.
- Main-process publication resolves image checksums/types against captured
  package bytes, reuses existing relationships or allocates a collision-free
  story-owned image relationship. Candidate relationships and model are proved
  before publication; source media and unrelated package entries stay exact.
- Typed cell borders and flat shading round-trip in Transitional and Strict
  stories. Rectangular horizontal, vertical and combined merges retain explicit
  continuation cells and logical grid shape. Merge moves selected paragraphs
  row-major into the anchor and requires matching cell formatting; split keeps
  anchor content rather than restoring its original per-cell distribution.
- Source-owned table layout, identity and merge topology remain immutable.
  Such tables allow paragraph/cell formatting, not merge/split or resizing.
  Nested tables, cell fields, arbitrary border/shading families and ambiguous
  grids remain unsupported.

Preview emits actual row/column spans and resolved border/shading CSS. Source
run RGB shading is checked independently, including theme/foreign-attribute
refusal. Merged conditional-style regions refuse when their cell resolutions
differ. Live story wrappers now use the same base typography as isolated print
measurement. Vertical overflow disables printing rather than silently allowing
story/body overlap. This is bounded browser geometry, not Word layout parity.

Validation: **402 tests / 25 files**, all four TypeScript configurations,
production build and whitespace checks passed. Native Save As and fresh-profile
reopen passed with real controls, canonical Accept All, loaded reused image,
range properties, object order, merged cell content and exact unrelated entries:

- `tmp/rich-story-expanded-7OKT3G/report.json`
- `tmp/rich-story-expanded-overflow-xrZ73a/report.json`
- `tmp/rich-story-table-layout-dxa-uqV34e/report.json`
- `tmp/rich-story-table-layout-pct-aP0QNk/report.json`

All reports record normal closure. Reproduce expanded positive/negative cases
with `scripts/rich-story-inline-edit-smoke.mjs --expanded` and
`--expanded --overflow`. The negative uses a deliberately insufficient top
margin. An earlier negative fixture actually fit isolated print geometry and
exposed differing live-preview typography instead; both issues were corrected
without relaxing fit checks. The Node ABI was restored after native checks.
External Word/printer parity and installer/release validation remain untested.

The final full repository run reports **3,952 tests / 343 files passed**
(`vitest run --maxWorkers=2 --testTimeout=20000`, log
`G:/Droid/rich-story-expanded-full.log`). The longer timeout accommodates the
previously observed Git/VCS timing failures; no tests were excluded.

## Remaining authoring stages

- Nonstandard story-part locations and broader source structures beyond the
  supported rich-model and exact-copy bounds.
- Broader rich-story editing: additional content/property families, mixed
  unsupported source structures, and source-preserving structural mutations.
- Further range properties, object kinds, uploaded media, nested tables and
  source-preserving width/row/topology authoring beyond the bounds above.
- Further continuous-boundary/restart/blank-sheet reference evidence and broader
  rich content across variants and section geometries.

This stage does not enable unsupported authoring or replace unknown source
objects with flattened HTML.
