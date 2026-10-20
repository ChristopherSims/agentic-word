# OOXML annotation expansion workstreams

Date: 2026-10-16

Status: Second bounded expansion validated.
Validated baseline: 2550 tests / 274 files,
five TypeScript configurations, production build and native safety pass.
This work does not claim arbitrary Word annotation interoperability.

## Second expansion: canonical bodies and visible comment review

Requested on 2026-10-16. Three independent workers own canonical rich body
support/properties, deeper/reversed revision-history proofs, and editor
highlights/hover bubbles/right-hand comment column. The parent owns annotation
combination integration, production/native validation and evidence.

Additional acceptance rules:

- Formatting-only body changes must alter canonical semantics. Do not bypass
  the coordinator's unchanged-model guard or authorize a package-only boolean.
- New body properties must have bounded typed values, exact source capture,
  safe rendering, canonical equality and publication/reimport proofs.
- Nested decisions must not implicitly consume pending child decisions.
  Bound depth/size and prove text visibility and text-tag conversions.
- Highlights, hover bubbles and comment cards are derived UI, not replacement
  annotation authority. Preserve overlaps, point anchors and thread identity;
  do not guess ranges through opaque source content or mismatched text.
- Verify actual imported preserved-block labels and top-level table block
  coordinates, not only synthetic editable paragraphs. A preserved label is a
  source-derived prefix of at most 500 UTF-16 characters; never highlight
  beyond the available proven prefix or pretend an atom has editable offsets.
- Keep the comment column outside editable, measured, previewed and printed
  document content. Hover/focus must not read privileged files or mutate the
  canonical document. Native changes still require source-bound review.
- Evidence directory: `tmp/comment-review-expansion-20261016-171151-fbdb7bf0/`.
  Supported cases and native evidence are recorded below.

Implemented second-expansion boundaries:

- `WordComment.body` optionally owns the exact capturable rich body. Formatting
  changes therefore participate in canonical equality; unchanged-model review
  remains unchanged. Older catalogs without the field still validate. A body
  claim must flatten to the exact canonical text and match its source.
- Text additionally supports six-digit RGB color and integer half-point font
  sizes 2–3276; paragraphs support left/center/right/justified alignment.
  Unknown properties, automatic/theme colors, complex-script sizes, duplicate
  properties and formatting attached to tabs/breaks still refuse.
- Proven insertion/deletion trees may reverse direction, repeat kinds and nest
  to depth eight. Pending descendants retain independent decisions. Destructive
  parents refuse until descendants are decided; surviving deletion ancestors
  retain `w:delText`. Empty pending markers remain independently decidable,
  including self-closing records exposed after unwrapping a parent.
- Highlight decorations, hover/focus bubbles and a separate comment column use
  proven source coordinates. Editable text, plain top-level tables and exact
  preserved-label prefixes are covered; unproven or unavailable ranges are
  omitted rather than guessed. Overlaps, point anchors and replies are retained.
- Sidebar replies/status changes use native review, never direct publication.
  Failed, cancelled or rejected review keeps the reply draft. Drafts are scoped
  by document, source path and thread: opening a file can reuse the active
  tab/document ID, and different files can share canonical comment IDs.
  The column and bubbles stay outside document measurement and print output.
- Integrated focused validation: **200 tests / 14 files**, all five existing
  TypeScript configurations and four explicit-discard close tests pass.
  Final UI hardening adds **50 passing tests / three files**, including
  committed-state node-view redraws, source-path draft isolation and typing
  hot-path guards.

## Second-expansion native results

- Combined harness: **68 checks / 24 cases**. This includes **four refusal
  checks** for a genuine body no-op and a destructive parent with pending
  descendants, and **64 publishing/UI checks** across 22 other cases.
- Formatting-only marks and color/size/alignment edits keep plain text
  unchanged, change canonical bodies, survive actual editor undo/redo and
  publish/reopen/restart. Canonical no-change review is unchanged.
- Reversed/deeper histories, rich-format-plus-history, empty-parent closure and
  self-closing records pass actual review/publication/restart.
- Native UI proves exact preserved-label overlaps/points, hover/focus bubbles,
  source-range navigation, document width and print isolation, file-switch
  draft isolation and actual sidebar Resolve approval/publication.
- A separate **eight-check UI lifecycle** also proves automatic narrow-screen
  collapse and the explicitly opened drawer after restart.
- Existing annotation harness: **19 checks**. Editor safety: **39 checks**.
  All normal shutdowns explicitly select Don't Save and await exit. The
  crash-recovery safety case deliberately terminates its owned process.
- Cases use isolated profiles; each publication/restart reuses its case's own
  profile. The UI case separately opens multiple source files in the same
  window/profile, including a reused document ID.
- Artifacts: `native-scope-final/`, `native-annotations-final/` and
  `native-ui-final/` under the evidence directory above. Earlier failures and
  their logs are retained. The first shared-profile run's stale operation
  refused safely; no guard was bypassed to make it succeed.
- Final post-hardening regression: **2550 tests / 274 files**, 348.91 seconds,
  with `--maxWorkers=1 --testTimeout=15000`. The initial default-limit run hit
  two existing five-second VCS timeouts. All five type configurations,
  production build, four close tests and final 50-test UI sweep pass.
- Electron 41.10.7 SQLite binding is restored after the final Node suite.
  The canonical coordinator is byte-identical to the first-expansion baseline.
  Source/build hashes and validation metadata are in `final-manifest.json`.
  No commits, printer jobs or interoperability/release-completion claims.

## Ownership

| Track | Scope | Integration owner |
| --- | --- | --- |
| Rich comment bodies | Canonical bounded body content/properties, source-owned publication and body editor | Worker implements backend/contracts/editor; parent integrates display/evidence |
| Revision histories | Additional provable source histories and accept/reject semantics, independent helper and regressions | Worker implements helper; parent wires catalog and resolution |
| Comment presentation | Source projection, preserved-label node views, highlights, bubbles and right column | Worker implements UI; parent hardens lifecycle and tests native behavior |
| Scopes and combinations | Proven nested scope, shared entry points, combined publication and native lifecycles | Parent integrates proofs/contracts and owns final validation |

Workers do not rebuild dependencies, switch SQLite ABI, build the app or run
Electron concurrently. The parent owns those steps and final integration.
Existing tracked and untracked changes remain intact; no commits or resets
are authorized.

## Acceptance rules

- Catalog support must correspond to a source-owned compiler adapter. A
  broader validator or enabled control alone does not establish support.
- Rich bodies must not flatten unknown XML. Preserve captured metadata,
  thread paragraph identities and unrelated package bytes where promised.
- Revision decisions need exact object ownership, unique identities and
  explicit atomic semantics. Ambiguous, competing or unmodeled histories
  remain preserved/read-only or refuse.
- Comment offsets must identify their exact physical paragraph/container.
  Reject guessed boundaries, unsupported nested containers and invalid
  Unicode boundaries rather than relocating a range silently.
- Combined operations must retain unrelated comments, revision identities,
  thread edges, anchor ranges and original package bytes, or demonstrate
  their explicitly intended source-derived changes.
- Prepared publication must bind the exact package, canonical snapshot,
  operation and receipt. Reimport/save/reopen/restart must retain the result.
- Test the negative space: namespace spoofing, duplicate IDs, malformed
  shapes, stale preparation and unsupported combinations must refuse.
- Normal native-test teardown calls close, explicitly chooses Don't Save
  for the unsaved-changes prompt, and awaits exit. A deadline is a failure.
- No physical or virtual printer jobs, external publishing or dependency
  changes are authorized by this annotation work.

## First-expansion results (historical checkpoint)

### Rich bodies

- Typed paragraphs, text with bold/italic/single underline/strike, and
  unformatted tabs/breaks. Limits: 64 paragraphs, 256 inline pieces and
  20000 flattened characters. Creation, replies and text-plus-format
  replacement travel through source-bound preparation and publication.
- Rich payloads remain side-channel operation data, not additional persisted
  `WordComment` fields. Exact source wrappers and thread metadata are retained;
  captured paragraph attributes require an unchanged paragraph count.
- Unknown properties/content, formatted tabs/breaks, forged wrapper metadata,
  duplicate attributes and invalid Unicode refuse. Flat replacement refuses
  when flattening would lose supported formatting or unsupported content.
- **Formatting-only replacements with identical plain text remain refused by
  native review.** The lower compiler proves a changed package with unchanged
  canonical catalogs, but that is not an end-to-end publication adapter.
  The coordinator's no-change guard remains intact. The native refusal test
  proves no staged candidate, unchanged source bytes and unchanged reopen.
  A canonical representation of rich bodies is still needed for this case.

### Histories and scopes

- Proven direct deletions inside an insertion support independent inner
  accept/reject and accept of the enclosing insertion without consuming
  pending deletions. Rejecting the insertion refuses until those deletions
  are resolved. Reverse/deeper nesting and unmodeled revision content refuse.
- Comment creation/movement preserves zero-width bookmarks, proofing and
  permission markers and rendered-page-break markers. Proven revision edges
  are valid boundaries; revision interiors refuse. Deleted text contributes
  zero anchor width. Table-hosted scopes require exact physical ownership.
- Combined rich-body/bookmark, thread/reply, independent-range and nested
  history lifecycles retain unrelated XML, identities and thread edges.

### Evidence

- Full regression: **2456 tests / 269 files**, 297.16 seconds; five type
  configurations and production build pass. Follow-up focused body/scope/
  publication and renderer tests: **64 tests / five files**.
- Combined native harness: **29 checks / 13 cases**, comprising 27 checks
  across 12 publishing cases and two checks for formatting-only refusal.
  Existing annotation harness: **19 checks**. Broad editor safety:
  **39 checks**. Shared close helper: **four tests**. Normal closes explicitly
  select Don't Save and await exit.
- Evidence: `tmp/annotation-expansion-20261016-145919-bfd0c106/`.
  No Word/printer comparison or release-completion claim; no print jobs or
  commits were made. Earlier layout/performance evidence remains separate.
