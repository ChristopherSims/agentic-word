# OOXML migration compatibility matrix

Date: 2026-10-19

Branch: `omxl-migration`  
Status: **Migration closed 2026-10-20** at its declared supported-feature
boundary. Canonical annotation expansion validated at **2550 tests / 274 files**, five TypeScript targets, production build, four close tests, 68 combined native checks / 24 cases, 19 existing annotation checks, 39 editor-safety checks and eight focused UI checks. Last expansion (bar body tabs) sealed 2026-10-20 with **1258 tests / 69 files** and nine proof sets. Earlier annotation/layout evidence is retained below. Release/installer validation is out of scope. Remaining
interoperability limits are the declared per-feature bounds in this matrix and
the six closure categories in [the migration plan](ooxml-migration-plan.md).

This document describes actual support, not the complete target feature list.
No runtime LibreOffice, Microsoft Word, server or AGPL dependency was introduced.

**Stage 5 bar body tabs are complete and sealed (2026-10-20).** The final
namespace-aware style-bar hardening validated on the current tree. Final
checkpoint: **1258 tests / 69 files**, five type targets/build, native
bar/decimal/default/clear **7/19/16/11**, browser
bar/decimal/default/inherited/clear **27/24/25/14/14**, and **10** story
checks; all nine native/browser runs closed normally with zero blocked
checks. Sealed manifest: `tmp/body-bar-tab-expansion-20261019-7047a85c/feature-validated-manifest.json`.
See [Stage 5 completion and bounds](ooxml-body-bar-tab-workstreams.md).
Heavy leaders, new hosts and new indent/bidi/wrapping
semantics remain outside completed support.

The last sealed bounded body expansion adds **verified-system decimal tabs** for
plain signed ASCII numbers with digits on both sides of one verified
Windows current-user `.`/`,` separator. Main re-proves system and package
authority. Unknown profiles and ambiguous fields refuse geometry. Real
loaded-font live/preview measurements align the separator's leading edge,
retain known leaders, and preserve inherited/direct/clear/default ownership.
Checkpoint: **1232 tests / 66 files**, five type targets/build; native
decimal/default/clear **19/16/11**, browser decimal/default/inherited/clear
**24/25/14/14**, and **10** story regressions. All seven native/browser runs
closed normally. Actual host evidence is dot; comma is unit-tested only.
See [decimal bounds](ooxml-body-decimal-tab-workstreams.md). Bar support is
sealed separately above. Heavy leaders, new hosts and new indent/bidi/wrapping
semantics remain outside completed support.

The previous bounded body expansion added **captured default tab intervals**. Actual
internal settings relationships supply `defaultTabStop`; an absent setting
uses 720 twips. Implicit targets are left/leaderless grid positions beyond the
last active custom target, based on measured advance. Clears remove custom
targets but do not suppress a separately proven grid. Settings/styles bindings,
single-line default geometry and first-custom-stop fit must be proven; no
virtual stops enter direct formatting or native XML. Standalone canonical-only
export remains explicit-stop-only. Existing host/layout exclusions remain.
Validation: **1138 tests / 60 files**, five type targets/build, sixteen native
default checks, twenty-five default browser checks and forty-nine prior
native/browser/story regressions.
See [default-interval bounds and evidence](ooxml-body-default-tab-workstreams.md)
and [clear-stop bounds](ooxml-body-clear-tab-workstreams.md).
At this checkpoint: no migration closure or release validation had been run. (The migration closed 2026-10-20; see the plan status.)

The preceding bounded body expansion adds **style-inherited explicit tab stops**:
document-default definitions, default/selected paragraph-style chains and
known direct overrides, with existing left/right/center stops and leaders.
Inherited metadata stays separate from direct formatting and is never
flattened into paragraph stops on save. Actual internal styles relationships,
source/context bindings and ordinary single-column hosts must be proven.
Numbering, tables, notes, headings, unsupported flow/alignment/indent/bidi,
wrapping and later body-tab kinds remain excluded. That checkpoint preceded
the separately proven default intervals described above.
Validation: **979 tests / 52 files**, five type targets/build, eleven native
checks, fourteen browser checks and nineteen prior body/story regressions.
See [inherited body-tab bounds and evidence](ooxml-body-inherited-tab-workstreams.md).
At this checkpoint: no migration closure or release validation had been run. (The migration closed 2026-10-20; see the plan status.)

The preceding bounded story expansion adds **conditional table-corner formatting**
in source-owned rectangular header/footer tables of at least 2×2 cells.
Each corner requires both corresponding table-look edge flags and overrides
bands/edges through existing supported cell, run and paragraph properties.
Unknown properties, missing authority, merged/unproven shapes and degenerate
corner tables still refuse. New table-style authoring is not added.
Validation: **411 tests / 37 files**, five type targets, build, four native
checks, fifteen browser checks and 37 prior story/body-tab checks. See
[corner bounds and evidence](ooxml-story-table-corners-workstreams.md).
At this checkpoint: no migration closure or release validation had been run. (The migration closed 2026-10-20; see the plan status.)

The preceding bounded body expansion adds **underscore leaders at explicit
left/right/center stops**, including mixed leader sequences. Loaded-font ink
descent expands the derived clip box without moving the text baseline or
changing the owned horizontal gap. Unknown ink metrics refuse; canonical text,
history and native tab metadata stay separate from paint.
Validation: **873 tests / 44 files**, five type targets, build, nine native
checks, fifteen Chromium cases with pixel/negative-control proof, twenty
real-engine ink/box checks and 83 prior body/story checks. See
[underscore-leader bounds](ooxml-body-underscore-leader-workstreams.md).
At this checkpoint: no migration closure or release validation had been run. (The migration closed 2026-10-20; see the plan status.)

The preceding bounded story expansion adds **middle-dot tab leaders in headers and
footers**, within existing story layout/source limits. Actual loaded-font
advance, bounded glyph text and DOM coverage must pass the shared print fit
gate. Native default/first/even variants, reviewed edits, exact unchanged
archive and save/restart are feature-proven. Validation: **299 tests / 22
files**, five type targets, build, three native checks, six Chromium cases
and 37 prior story/body-tab smoke checks. See
[story middle-dot bounds](ooxml-story-middle-dot-workstreams.md).
(Checkpoint-time scope note; the migration closed 2026-10-20.)

The preceding bounded body expansion adds **hyphen and middle-dot leaders** at direct
explicit left/right/center stops, including mixed patterns, dots and no-leader
gaps. Actual chosen-glyph advances and baseline probes remain display-only;
native metadata and canonical text stay separate. At that checkpoint
underscore/heavy/unknown leaders and unproven layouts refused. Underscore body
support followed separately above. Story middle-dot support followed
in the separately bounded expansion above.
Feature checks: **722 tests / 36 files**, five type targets, build, nine native
checks, eighteen Chromium cases and 73 existing native/browser tab regressions.
See [patterned-leader bounds](ooxml-body-pattern-leader-workstreams.md).
At this checkpoint: no migration closure or release validation had been run. (The migration closed 2026-10-20; see the plan status.)

The preceding bounded body expansion adds **dot leaders** at direct explicit
left/right/center body tab stops, including mixed dot/no-leader sequences.
Loaded-font period advances and external baseline probes paint only derived
gaps; dots never become canonical text or atom attributes. Unknown leaders,
unavailable metrics, exceeded budgets and unproven wrapping refuse.
Feature checks: **554 tests / 28 files**, five type targets, build, nine native
checks, twelve Chromium cases and 52 existing native/browser tab regressions.
See [dot-leader bounds and evidence](ooxml-body-dot-leader-workstreams.md).
(Checkpoint-time scope note; the migration closed 2026-10-20.)

The preceding bounded body expansion: ordinary source-owned paragraphs can contain
editable `wordTab` atoms with proven direct left, right and center stop sequences
and no leaders.
Source run/paragraph properties survive edits; unknown inheritance and complex
contexts remain protected/refused. Display-only loaded-font geometry powers
live and preview stops, with fatal Print/PDF refusal rather than guessed
default stops. A separate guarded insertion control does not remap Tab.
Mixed known kinds are supported. Each tab uses the first forward stop's own
alignment, not its ordinal. Overlap, right-edge overflow, unknown/default/
inherited stops, leaders and unproven wrapping refuse.
Feature validation: **470 tests / 24 files**, five type targets, build, seven
mixed native checks, nine Chromium cases and thirty-six uniform-mode native/
browser regressions. (Checkpoint-time scope note; the migration closed 2026-10-20.)
See [mixed-tab bounds and evidence](ooxml-mixed-body-tab-workstreams.md),
[center-tab evidence](ooxml-center-body-tab-workstreams.md),
[right-tab evidence](ooxml-right-body-tab-workstreams.md) and
[original left-tab evidence](ooxml-body-tab-workstreams.md).

Latest bounded annotation expansion adds optional canonical rich bodies,
unchanged-text formatting edits, six-digit RGB color, half-point font sizes
(2–3276) and paragraph alignment. Proven insertion/deletion histories support
mixed/reversed nesting through depth eight, including empty pending records.
Destructive ancestors cannot consume pending descendants implicitly.
Source-derived highlights, hover/focus bubbles and a separate comment column
use exact editable/table/preserved-label coordinates. Sidebar mutations still
require native review; drafts remain scoped by document and thread.
Unknown rich properties, theme/automatic colors, complex-script sizes,
revision-interior scopes and unproven histories still refuse.
Canonical no-change review is unchanged. Actual native proof covers
formatting-only undo/redo/publication/restart, reversed/deeper/empty histories,
preserved-label overlaps/points, bubbles, sidebar resolve, source-file draft
isolation and print/narrow-screen UI boundaries. Full regression uses a
15-second per-test limit after two default-limit VCS timeouts.
See `docs/ooxml-annotation-workstreams.md` for limits and evidence.

Previous bounded expansion: typing avoids redundant work and defers display-only
pagination until 250 ms idle, without coalescing authoritative edits or recovery.
Controlled auto-backup runs improve large HTML keydown-to-paint p95 80 → 64 ms
and native DOCX 128 → 88 ms; default large-document p95 remains 40 ms and long
tasks remain. Keep-next/table placement and table-row note reservations pass
seven real-browser checks; seven PDF fixtures pass stricter provenance/font
evidence validation. Display/print keep-group behavior still differs, notes in
split cells use row-start ownership, and merged leading headers remain limited.
Word is unavailable, LibreOffice reference coverage is token-only, and printer
spool comparison remains blocked. No print jobs were sent.
Details: `docs/ooxml-layout-performance-workstreams.md`.
Evidence: `tmp/layout-performance-integration-20261016-610bc925/`.

Previous bounded expansion: header/footer table-style bands support inherited
`tblStyleRowBandSize`/`tblStyleColBandSize` values **1..64**, defaulting to one
and overriding per axis in derived styles. Captured table-look flags,
formatted-edge exclusion and conditional precedence remain authoritative.
Duplicate, foreign, extended and out-of-range sizes refuse. Nine native
checks prove every cell of a grouped 4×4 table, restart colors, real PDF
export, original-byte preservation and overflow refusal. Corner regions were
unsupported at that checkpoint and are now supported within the bounds above.
Conditional row/table properties remain unsupported; no new table-style
authoring or Word layout parity is claimed.
Evidence: `tmp/story-table-band-evidence-20261016-b7d4303d/`.

Previous bounded expansion: `lumOff`/`satOff` accept integer -100000..100000
through source import, reviewed authoring, derived assets and ordered color
resolution; other modeled kinds stay 0..100000. The dialog preserves all eight
unique staged transforms instead of truncating earlier entries. Negative-offset
inherited preview color, restart, actual PDF export, original-byte preservation
and overflow refusal pass seven real Electron checks. Reviewed publication
tests separately prove exact signed XML and untouched unrelated parts.
Evidence: `tmp/signed-theme-offset-evidence-20261016-cfb006dc/`.

Previous bounded expansion: editable classic-comment roots can resolve/reopen
through real native review, publication and restart. Explicit resolve reuses a
proven paragraph identity or allocates one for a single-paragraph definition,
then creates verified `commentsExtended` root metadata. Reopen preserves body,
definition and identity; already-open classic comments remain byte-exact.
Ambiguous identities, rich/read-only definitions and reply status editing refuse.
Sealed plans require matching explicit resolve/bootstrap/receipt identities.
All 19 Electron checks across nine annotation cases pass, including classic
reopen and a second restart. Evidence:
`tmp/annotation-status-evidence-20261016-66d18ccd/`.

Previous bounded expansion: explicit post-insertion drawing references
(horizontal page/margin/column; vertical page/margin/paragraph/line) in
standalone and mixed-paragraph anchored runs. Unspecified references preserve
the source. Quote-aware scalar edits retain extension attributes and captured
geometry; duplicate positions/reference attributes and active simple-position
anchors refuse. Nine real Electron lifecycle checks include edited-reference
save/reopen/restart and continued edits/deletion. Evidence:
`tmp/drawing-reference-evidence-20261016-c481e7d2/`.
The bounded annotation pass is recorded above. No new Word layout parity or
arbitrary geometry support is claimed.

Previous bounded expansion: reviewed `sat`/`satMod`/`satOff` theme transforms
(integer 0–100000, per-step saturation clamping), plus hexadecimal, full-width
decimal and circled decimal (1–20 only) list labels, including source-owned
header/footer lists. Namespace-spoofed transforms and transforms with extension
attributes/content remain preserved and refuse replacement. Reviewed mutation
tests prove package/reopen correspondence; seven real Electron checks prove
preview color, full-width list/PDF output, restart and overflow refusal.
Evidence: `tmp/style-theme-list-evidence-20261016-6e820c9a/`.
Further drawing geometry and annotation expansion remain on the same task.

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
| Tabs inside ordinary body paragraphs | Editable `wordTab` atoms with source-proven direct/inherited left/right/center and verified-system decimal stops, none/dot/hyphen/underscore/middleDot leaders, layered clears and captured package/default-720 intervals; run/paragraph properties stay native | Separate bounded insertion control, no key remapping or flattened virtual stops. Loaded-font live/preview geometry uses the first forward custom target, then implicit left/leaderless grid targets beyond the last custom target. Single-line fit, exact profile/source bindings and first-custom-stop fit are required. Decimal fields are plain signed ASCII numbers with one verified Windows regional dot/comma and digits on both sides. Bar/heavy, numbering, tables, notes, headings and new indent/bidi/wrapping semantics remain outside scope. See [decimal bounds](ooxml-body-decimal-tab-workstreams.md), [default bounds](ooxml-body-default-tab-workstreams.md) and [mixed bounds](ooxml-mixed-body-tab-workstreams.md) |
| Page breaks embedded inside an ordinary body text paragraph | Editable `inlinePageBreak` atom, with source-bound import/edit/export and single-column measured pagination | Explicit inline toolbar control keeps remaining paragraph text; Ctrl+Enter/block breaks unchanged. Unknown break attributes, column/clear breaks and unsupported table/note/story/wrapped source contexts remain preserved/refused. Print/PDF refuses columns, numbering, headings and other unproven inline-break contexts. See [feature bounds and evidence](ooxml-inline-page-break-workstreams.md) |
| Bar stops inside ordinary body paragraphs, Stage 5 complete | Working-tree nonconsuming rules, including zero-tab paragraphs, inherited definitions and direct clears | Final validation sealed 2026-10-20: **1258 tests / 69 files**, five type targets/build, native/browser proof sets closed normally with **7/27** bar checks and all tab regressions. (Checkpoint-time scope; the migration closed 2026-10-20.) See [bar workstream](ooxml-body-bar-tab-workstreams.md) |
| Direct paragraph spacing/indentation/tabs/keep flags | Versioned metadata and source-preserving edits | Native output |
| Captured and Lexicon named styles | Captured references; bounded native style authoring, conflicting identifiers refuse | Native registered styles |
| Style/theme inheritance and numbering | Level-aware run toggles, nearest-value typed `basedOn` chains and absolute direct overrides; reviewed linked styles, source-owned script-font selection (`Jpan`↔`Hrkt` alias, `Cher`/`Cans`, RTL/complex-script OpenType feature shaping) and ordered tint/shade/lumMod/lumOff/alpha/sat/satMod/satOff transforms plus `scrgbClr` linear-RGB gamma conversion; bounded list overrides/restarts, including hex/full-width/circled labels. Unknown structures refuse | Headings/basic lists; captured catalogs/assets require their source. Full complex inheritance/theme/list semantics remain staged; see [inheritance bounds and evidence](ooxml-style-inheritance-workstreams.md) |
| Tables | Bounded merged/nested tables, row height/cantSplit, cell vertical alignment/shading/noWrap and table alignment; unmodeled property metadata is preserved and refuses destructive edits; unsupported fields/drawings/continuations stay opaque | Native horizontal/vertical merges, nested tables and bounded row/cell properties |
| Images | Floating drawing toolbar/dialog exposes insertion, dimensions/alt text, alignment/offset, bounded post-insertion references, wrapping/distances, behind-text, polygons, glow/outerShadow/innerShadow/softEdge/reflection/blur and deletion. Real-app save/reopen/restart/edit/clear/delete/continued-save proof passes with exact models and original/media preservation. Captured geometry remains read-only; mixed anchored runs retain source identity/order | Embedded block/inline images and bounded anchored output; advanced editing requires a captured native DOCX. The editor drawing node is not a Word-layout/effects parity renderer |
| Footnotes/endnotes | Editable rich bodies, bounded table insertion/removal and new table-bearing notes; numbering/position edits (capturing both `w:footnotes`/`w:endnotes` and `word/settings.xml` `w:footnotePr`/`w:endnotePr`) and durable derived bindings; unsupported drawings/fields/revisions refuse | Native rich paragraph/table/nested-table note output within the modeled subset |
| Single-section page geometry | Native geometry edits; other section properties retained | Native geometry output; explicit Letter defaults |
| Multi-section story placement follow-up | Complete same-page continuous-section membership; governing-section first-page flags and bounded policy selection; native four-page default/first/even inheritance and missing-even blank evidence | Display-only correctness stage; broader rich-story authoring and universal Word parity remain open. See [bounds and evidence](ooxml-section-story-workstreams.md) |
| Section-specific header/footer authoring follow-up | Reviewed selected-section creation, link/unlink, inherited nonblank suppression with explicit blanks, and independent copies for shared explicit owners across variants; ownership-guarded rich editing | Bounded to supported captured models and top-level Word story parts; first/even activation remains explicit, opaque duplication and universal Word parity remain outside scope. See [bounds and evidence](ooxml-section-story-workstreams.md) |
| Rich-story inline/cell editing follow-up | Marked ordinary line-break correspondence; text edits around protected atoms; bounded text-run insertion/reordering and Unicode code-point range formatting; styled multi-paragraph cell editing with outer review | 64-node inline bound; captured styles and bounded logical rectangular tables only; unsupported break payloads, opaque structures, nested tables/cell fields and unmodeled cell properties refuse. Controlled object movement/insertion and cell properties expand this checkpoint below. See [bounds and evidence](ooxml-section-story-workstreams.md) |
| Source story-table layout preservation | Reviewed cell edits retain fixed/percentage table and cell widths, grid-column widths, fixed/autofit setting, row height/rule, cannot-split, repeat-header/hidden flags, row alignment and spacing | Source-owned typed layout is immutable; table identity/order/dimensions and merge topology are pinned. No new width/row/topology authoring. Unknown/ambiguous properties and invalid logical grids refuse. DOCX preservation is verified, not Word-equivalent browser/PDF geometry. See [bounds and evidence](ooxml-section-story-workstreams.md) |
| Expanded rich-story authoring | Color/font/size/RGB-highlight ranges; verified package-image and PAGE/NUMPAGES insertion and adjacent movement; typed cell borders/shading; rectangular horizontal/vertical/combined merge/split; span-aware preview and overflow refusal | No uploads/arbitrary fields; no movement across breaks/paragraphs; no cell fields/nested tables. Merges require matching cell formatting; split does not recover original content distribution. Source-layout topology stays immutable; differing merged conditional-style regions refuse. Review, Save As, package-byte preservation and fresh-profile native reopen verified. See [bounds and evidence](ooxml-section-story-workstreams.md) |
| Header/footer stories | Source-bound character-style chains, conditional table regions with captured tblLook, rich styles/lists/media/rectangular tables and measured left/center/right/decimal/bar/cleared/default-interval (`w:defaultTabStop`/720 twips) tabs with per-line indents, alignment/bidi, center leaders, multi-line `<w:br/>` tab lines, and soft-wrapped multi-line tab paragraphs (`data-word-tab-wrappable="true"`, per-line `Range.getClientRects()` geometry verification). Preview/PDF use the same font/image-loaded geometry and margin-fit gate. Out-of-bounds wrapped lines and unknown styles/media refuse | Native default/first/even stories; rich source resolution requires captured DOCX and exact correspondence |
| Typed story fields | Main-owned measured PAGE/NUMPAGES, REF display switches (`\* Upper|Lower|FirstCap|Caps` and `\* <numberFormat>`), and structured multi-entry TOC (`\n a-b` omit window, `\t "Style,level,…"`, `\b Name` bookmark scope, `\p`, `\h`, `\u`, `\z`, `<w:tab/>`/`<w:br/>` caches) with exact heading correspondence. Stored PAGE requires uniform selected-occurrence labels; repeated/chapter ambiguity refuses | Captured package required for native operations; arbitrary/unmodeled instructions never execute |
| Section/note numbering | Decimal/decimalZero/Roman/Word repeated-letter labels, measured chapters, bounded page/section note restarts, synthetic endnote ownership and captured custom marks that do not consume counters, projected into both Print Preview/PDF and the live editing canvas (superscripts, note section headers and display-only ProseMirror inline decoration hiding duplicate adjacent literal custom-mark runs). Styled note paragraphs remain typed; matched source-owned supplemental note fonts project with strict correspondence | Native start/format/section controls. Ambiguous chapters, unproven fonts/notes, unsupported placement and nonconvergence refuse |
| Comments/revisions/complex fields/citations | Proven row/cell marker resolution, safe paragraph-mark acceptance, provable paragraph-mark merge (`paragraph-mark-delete` accept and `paragraph-mark-insert` reject), exact section snapshot accept/reject, `w:pPrChange`-backed numbering restoration (`numberingCompoundRevision`), and atomic grouped move/compound structural histories. Captured modern and bootstrapped classic (`commentsExtended.xml`) reply creation and proven non-leaf reply subtree reanchoring seal linkage into exact prepared plans; body/definition bytes remain unchanged where promised. Cycles, cross-root moves and unprovable histories refuse | Source-bound catalogs require captured package adapters; unsupported exports refuse |
| Equations and mixed source objects | Per-token (`equationTokens`) and whole-text captured OMML equation `m:t` editing + structured MathML (`m:f`, `m:sSup`, `m:sSub`, `m:sSubSup`, `m:rad`, `m:nary`, `m:d`, `m:eqArr`, `m:func`, `m:limLow`, `m:limUpp`, `m:acc`, `m:bar`, `m:box`), bounded chart title/series cache edits + SVG preview, SmartArt node-text edits (`data*.xml` + proven `drawing*.xml`), and picture alt-text/extent edits + data-URI preview, mixed with byte-pinned field/revision/marker/OLE slots. Explicit structural controls insert, remove and reorder equations/charts/bounded SmartArt within captured Transitional body/table/note paragraphs. OLE payloads never execute. Native dialog/save/restart and structural lifecycle proven | General object authoring or export without its captured package refuses. Objects with verified visual rendering (`wordObjectRendered`) print; unrendered visible objects/slots block preview/PDF |
| Editable page sheets | Display-only measured paragraph/table-row gaps, vertically merged row groups, heterogeneous per-section page bands (`bands`), equal-width and modeled unequal-width (`w:col` widths/spaces) multi-column flow (`column-count`/`column-gap`/`column-rule`, `data-editor-column-widths`, `data-editor-column-gaps`, `data-editor-column-offsets`), repeated table header clone decorations (`div.lexicon-editor-repeat-header[data-editor-page-repeat-header]`), mid-cell vertical table splitting across pages (`data-editor-page-gap-kind="cell"` and companion cell spacers `data-editor-page-gap-companion`), exact `reachPage` placement after oversized atomic objects, multi-block `keepWithNext` chains and bounded footnote reservation; visible limitation footer only for overflowing/malformed unequal columns or unsplittable `cantSplit`/merged oversized rows | No artificial canonical page breaks. Malformed/overflowing unequal column budgets and unsplittable `cantSplit`/vertically-merged oversized rows report explicit display-limitation disclosures |
| Automatic pagination/real print preview/PDF | Measured mixed-size sections, actual unequal/equal-width column slots, per-page multi-column note space, odd/even blanks, footnote continuation and trailing endnotes; opaque/unknown/approximate/non-converging layouts block printing, informational warnings do not | Local measured sheets and isolated Electron PDF; no Word pagination parity claim |
| Native tool approval/restore matrix | 54 native checks pass, including measured NUMPAGES/TOC, rich story create/update/save/reopen, theme transforms/script fonts, modern comment threads and prior approval/restore checks | Bounded operations only; unsupported structured enum values explicitly reject |
| Packaged macOS/Linux interoperability | Unverified | Unverified |

## Current six-workstream + Phase 6 editing/layout evidence (2026-10-15)

- Final serial suite: **2230 tests / 257 files**. All five TypeScript configs (`tsconfig.json`, `tsconfig.node.json`, `tsconfig.web.json`, `tsconfig.test.json`, `tsconfig.mcp.json`), production build and Electron SQLite ABI pass.
- Real Electron & Chromium smoke harnesses (`tmp/six-track-evidence-20261015/`):
  - `scripts/editor-pagination-smoke.mjs` (11/11): heterogeneous per-section page bands (`bands`), repeated table header clone decorations (`div.lexicon-editor-repeat-header[data-editor-page-repeat-header]`), equal-width and unequal-width (`data-editor-column-widths`, `data-editor-column-gaps`, `data-editor-column-offsets`) multi-column flow, mid-cell vertical table splitting across pages (`data-editor-page-gap-kind="cell"` + `[data-editor-page-gap-companion]`), and dirty-close `"Don't Save"` handling.
  - `scripts/custom-note-mark-smoke.mjs` (10/10): live editing-canvas source-formatted note superscripts (`III`, `†`, `IV`, `‡`), note section headers, display-only ProseMirror inline decoration hiding duplicate adjacent literal custom-mark runs, and exact agreement with Print Preview and exported PDF (`word/settings.xml` and `word/footnotes.xml` `w:footnotePr`).
  - `scripts/rich-story-tab-layout-smoke.mjs` (10/10) & `scripts/rich-story-preview-smoke.mjs` (7/7): default tab intervals (`w:defaultTabStop`/720 twips), bar tabs (`w:val="bar"`), layered cleared tabs (`w:val="clear"`), per-line indents, alignment/RTL (`bidi`), center leaders, `<w:br/>` multi-line tab layout, soft-wrapped multi-line tab paragraphs (`data-word-tab-wrappable="true"`, per-line `Range.getClientRects()` verification), and default-tab (`\t`) TOC field cache rendering.
  - `scripts/numbering-field-layout-smoke.mjs` (7/7): structured TOC switches (`\n`, `\t`, `\b`), `REF` case/number display switches, multi-entry `<w:tab/>`/`<w:br/>` TOC field caches, and canonical version commit without snapshot warnings.
  - `scripts/annotation-structural-reply-smoke.mjs` (14/14, including 7 real LibreOffice PDF conversions) & `scripts/annotation-native-electron-smoke.mjs` (16/16 across 8 cases): provable paragraph-mark merge (`paragraph-mark-delete` accept / `paragraph-mark-insert` reject), `w:pPrChange`-backed numbering restoration (`numberingCompoundRevision`), classic-comment reply bootstrap (`commentsExtended.xml`), non-leaf reply subtree reanchoring, row deletion, section snapshot restoration, reply creation and leaf reanchoring.
  - `scripts/ooxml-inline-objects-smoke.mjs` (7/7) & `scripts/word-object-edit-smoke.mjs` (5/5): per-token (`equationTokens`) and whole-text OMML equation editing + structured MathML preview, bounded chart title/series cache edits + SVG preview, SmartArt node-text edits (`data*.xml` + synced `drawing*.xml`), picture alt-text/extent edits + data-URI preview, `wordObjectRendered` print gate, and forged-slot refusal.
  - `scripts/anchored-drawing-smoke.mjs` (7/7) & `scripts/interoperability-expansion-smoke.mjs` (4/4): floating drawing lifecycle and move/format revision resolution.

## Historical five-workstream evidence (2026-10-15)

- Final serial suite: **2140 tests / 255 files**, **281.59 s**, `tmp/five-track-final-regression.log`. Four typechecks, build and restored Electron SQLite ABI pass.
- Real Electron: four annotation review/publication/restart cases (eight checks), five equation/object lifecycle checks, eight advanced editing-pagination checks, seven numbering/history checks, seven rich preview checks and seven custom-mark checks. Existing editor/recovery, repeated-save/recovery, broad OOXML and MCP workflows also pass.
- Rich preview proves an actual 384px right tab stop, character-style typography, conditional first-row table style, raster/list output, PDF extraction, source preservation, restart, unpublished edits and overflow refusal. The separate Chromium tab harness passes six geometry/refusal checks.
- Combined note/field Approve/Accept All now records a version commit without the canonical snapshot warning. CSSOM-only equivalence remains strict about non-style model/content drift.
- Valid section rejection restores Letter geometry from an A4 snapshot; only a captured pending section revision may advance page/section metadata. Typed note nodes no longer enter the physical body-order check.
- PDF export explicitly declares UTF-8. The native custom-mark PDF contains exactly two occurrences of each dagger (reference plus note label), not mojibake or duplicates.
- Editing-canvas note widgets still show navigation ordinals beside retained source literal marks; source-formatted/custom reference labels are proven in Print Preview/PDF, not full editable-note glyph parity.
- The default-tab TOC cache workflow exposed a new intentional print refusal. The successful end-to-end numbering fixture uses captured `TOC \p " - "`; unsupported default intervals were not approximated or silently accepted.
- Retained generated DOCX/PDF/screenshots/reports: `tmp/five-track-evidence-20261015/{annotations,objects,numbering,stories,customMarks}/`; pagination: `tmp/editor-pagination-pAw8WN/`. Logs: `tmp/five-track-*.log`.
- No provider authorization was expanded, no physical print jobs were sent, no workspace commits/pushes or destructive Git operations were performed. The old unsigned Windows package predates this integration and was not revalidated.

## Historical rich header/footer preview evidence

- **1907 tests / 231 files** pass serially in **260.37 s**: `tmp/rich-preview-full-1791997161885.log`. All four type checks and Electron build pass. This extends, rather than replaces, the historical drawing and seven-track gates below.
- **Six actual-app checks** pass: package-owned raster resolution at exact captured dimensions; inherited paragraph typography/color/alignment, numbering override and base table styling; real Export PDF text extraction plus embedded raster output; original DOCX byte preservation; restart/reopen without persisted renderer assets; unpublished body edits; and visible Print/PDF refusal for a rich header exceeding its captured margin. The first check groups the rendering assertions. Harness: `scripts/rich-story-preview-smoke.mjs`; retained report, screenshot and PDF: `tmp/rich-story-preview-evidence-Oaj8PS/`.
- Source resolution is capability-scoped and pins the physical package, current canonical snapshot and accepted candidate before/after resolution. It compiles ordinary unpublished edits to a logical package without publishing or repairing accepted models. Renderer results are document/model/story-pinned and invalidate on change.
- This removes the blanket rich-story printing block for supported content. Unsupported source properties and overflow still refuse. Typed fields display their captured caches; this is not general field execution, conditional-table/character-style/custom-tab coverage, Word/font/layout parity or physical-printer proof.

## Historical anchored drawing integration evidence

- **1899 tests / 230 files** pass serially in **254.92 s**, with all four type checks, Electron build and editor/recovery smoke passing. The first two-worker run had one VCS timeout and one obsolete test expecting all source overwrites to fail; the test now enforces the actual policy: verified current-source saves are allowed, unrelated Save As destinations remain protected. `tmp/anchored-drawing-full-regressions-final.log`, `tmp/anchored-drawing-integration-build.log`, `tmp/anchored-drawing-editor-smoke.log`.
- **Seven real-app drawing lifecycle checks** pass through the toolbar/dialog and File menu: insertion with alignment/wrapping/glow; Save As/reopen; restart/reopen; post-restart offset/polygon/shadow editing with glow clearing; explicit wrapping/effect clearing; deletion/save/reopen; and ordinary editing/save after deletion and another restart. `scripts/anchored-drawing-smoke.mjs`, `tmp/anchored-drawing-native-lifecycle.log`. Disposable documents/assets are selected through controlled OS dialogs; renderer transactions, IPC, compiler, publication and reopen are real. No live provider or Word/printer parity is implied.
- Reopening now restores separately hashed, verified derived publication bindings instead of dropping drawing provenance. Removing the last authored drawing explicitly clears its stale bindings, allowing subsequent saves. Canonical admission accepts bounded authored polygons and explicit reference edits; captured geometry remains read-only and unsupported source drawing semantics still refuse.

## Historical seven-track integration evidence

- Four typechecks and build pass. Full suite: **1887 tests / 229 files**, **147.09 s**, using `vitest run --maxWorkers=2`: `tmp/ooxml-seven-track-full-regressions-constrained.log`. The initial unconstrained run had three persistence timeouts; isolated reruns and the complete bounded-concurrency run passed.
- Native workflow: **54 pass / 0 block / 0 fail**, `tmp/ooxml-seven-track-native-workflows.log`. Editor/recovery and MCP smoke pass; native editor startup was **1025 ms**. Seven measured PDF fixtures pass: `tmp/layout-seven-track-final-20261009/report.json`. Physical printing remains blocked, with no jobs/settings changes.
- Same 90-key/70-ms typing benchmark: small/HTML/OOXML p95 **64/120/176 → 32/32/40 ms**. Large HTML/OOXML observed long tasks **86/85 → 0/1**, with the remaining task **64 ms**. `tmp/typing-latency/track7-post-stats-isolation.json`. This is not a universal zero-long-task claim. Only display analytics are deferred; authoritative capture still runs for each transaction and ordered journals remain uncoalesced.
- Drawing worker incident: an unauthorized checkout discarded uncommitted drawing code. Original source lines were recovered from session snapshots, retained as immutable evidence, and used as the merge base. **14 protected declarations** independently compare exactly. This proves recovered source-line/declaration preservation, not original filesystem byte identity. Evidence: `tmp/advanced-image-recovery-1791572864849/retained-declaration-verification.json` and `recovery-report.md`.
- **1919 tests / 233 files** pass serially in **264.33 s**: `tmp/numbering-full-regressions-final.log`. Four types/build and real-editor/recovery safety pass. **Six native numbering checks** verify source-policy footnote/endnote page/section restarts and bodies in real PDFs, physical chapter/Roman PAGE/NUMPAGES, inherited-heading TOC correspondence through actual Approve/Accept All, and scoped prepared publication/restart/reopen. Harness: `scripts/numbering-field-layout-smoke.mjs`; retained PDFs/screenshots/report: `tmp/numbering-field-layout-evidence-hWHCVj/`. Ordinary Save alone is not the publication proof. A canonical-version-recording warning was observed on the combined basic-note review fixture; exact prepared publication and reopen passed.
- Still open: richer conditional-table/character-style/custom-tab story layout; ambiguous chapter pages/custom note marks/unsupported placements; supplemental Unicode-script resolution/gamma-linear effects; broader mixed drawing structures; Word/printer/platform/live-provider/release parity. These gates do not establish complete migration or production readiness.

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

## Field, TOC and numbering expansion (2026-10-16)

- Native `\* Hex` authoring/verification for PAGE, NUMPAGES and numeric REF;
  one captured text-neutral formatting modifier may accompany a display switch.
  Unknown/duplicate/conflicting switches, numeric pictures and unsupported REF
  semantics refuse rather than being silently ignored.
- Shared section/page/note hexadecimal, full-width decimal and circled decimal
  (1–20 only) projections. Source-approved field formatting uses raw counters in
  both preview and PDF, retaining source run styling.
- TOC `\w`/`\x` typed authoring, exact tab/line-break entry derivation and native
  cache/preview serialization; default entry controls become spaces. Scoped
  bookmarks select exact paragraph ranges, including bounded table-cell spans.
- Chapter checks are story-scoped for PAGE; formatted NUMPAGES is independent
  of chapter prefixes. Main rechecks all chapter heading occurrences and refuses
  missing/out-of-order or distinct same-page chapter values. Different repeated
  PAGE occurrences still refuse a single verified persisted cache.
- Unsupported source structures remain preserved or explicitly refused.
  Body-tab paragraphs remain opaque to canonical layout, even when a TOC's
  `\w` entry text is derivable. Locale-dependent text formats, TC/SEQ TOCs,
  hyperlinked result regions, numeric pictures and format-switched chapter PAGE
  are not claimed. No new Word/LibreOffice pagination or rendering parity proof.

Validation: **2290 tests / 260 files**, five TypeScript configurations, production
build and smoke-script syntax pass. `scripts/field-fidelity-smoke.mjs` passes
three real Electron checks (preview/PDF labels, measured TOC Approve/Accept All,
publication/restart and exact untouched-part preservation).
`scripts/numbering-field-layout-smoke.mjs` passes all seven existing
chapter/footnote/endnote review/history/preview/PDF/restart checks.
New-format PDF text extraction passes before and after restart. Evidence:
`tmp/field-numbering-evidence-20261016-171844fa/`.

## Structural inline-object authoring (2026-10-16)

Equations, literal-data bar/line/pie charts and bounded vertical-list SmartArt can
be inserted into existing captured body, table-cell and note paragraphs, removed,
and reordered within their paragraph using the captured-objects dialog. The
compiler rechecks the source, preserves protected slots and source run properties,
allocates and verifies package relationships/parts/content types, and recaptures
provenance. Derived correspondence supports repeated live saves and restart
without rewriting the authored editor snapshot. Last-object removal and empty
paragraphs are supported; unused source parts are retained.

This is Transitional-only structural editing, not arbitrary object authoring in
new/unbound paragraphs or cross-story moves. Fields, revisions, markers, pictures
and OLE payloads remain structurally protected. SmartArt remains unrendered
locally and blocks preview/print. Ordinary annotation-only body paragraphs retain
their existing adapters; residual slots from structural deletion use ignorable
source metadata. Word layout parity and general SmartArt layouts are not claimed.

Validation: **2273 tests / 259 files** pass, including **92 focused object tests /
six files**; all five TypeScript configurations, production build, smoke-script
syntax and diff whitespace checks pass. `scripts/word-object-edit-smoke.mjs`
passes eight real Electron dialog/save/restart checks, including insertion,
repeated saves, reorder, deletion/reopen, immutable-slot/media preservation and
forged-field refusal. Native importer reparse is not a new Microsoft Word or
LibreOffice interoperability certification.


## Remaining work

The advanced tracks, expanded four-track pass and typing fix are integrated within the bounded
contracts in the feature table. Unsupported edits still refuse; they are not
counted as supported merely because a refusal test passes.

- General Word pagination/font/printer parity and controlled spool comparison.
  Split paragraph fragments retain natural margins and may leave bounded slack.
- Additional page/note formats, unsupported field switches, full Word TOC
  layout, and ambiguous chapter/continuous-section stored PAGE occurrences.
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
  documents stays disabled. (Checkpoint-time note; the migration closed 2026-10-20.)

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
