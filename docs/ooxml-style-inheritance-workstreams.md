# Style/theme/list expansion: inheritance correctness

Date: 2026-10-23

## Scope

First bounded correctness stage, not full Word style/theme/list parity.

The effective run-property resolver now retains document-default, table,
paragraph, character, and direct-formatting boundaries. Previously it flattened
them into one list and assigned every boolean using last-value-wins semantics.
That gave the wrong result when toggle properties occurred at multiple style
levels.

### Corrected behavior

- Within a paragraph or character `basedOn` chain, the nearest specified value
  wins. Each ancestor is **not** a separate toggle level.
- Table-style base and conditional fragments merge as one table level; existing
  conditional precedence stays unchanged.
- Across table, paragraph, and character levels, modeled toggle flags combine
  relative to the document default. With a false default, an odd number of
  effective true levels enables the property. With a true default, Word enables
  it when the number of effective false levels is even.
- A missing level value uses the document default, rather than inventing a
  reset or another toggle. Explicit direct formatting sets the absolute result.
- This applies to modeled `b`, `i`, `strike`, `caps`, `smallCaps`, and `vanish`.
  Complex-script `bCs`/`iCs` stay separate from Latin `b`/`i`.
- Scalar and reset properties (color, size, underline, highlight, etc.) keep
  ordinary override/reset semantics.
- Paragraph references must target paragraph styles. `basedOn` chains must stay
  within their style type. Missing styles, cycles, excessive depth, and
  cross-type inheritance refuse instead of borrowing unrelated semantics.
- A linked paragraph/character pair is not an extra `basedOn` ancestor.
- The resolver only derives display data. It does not rewrite styles, copy
  inherited formatting onto canonical run marks, or flatten source XML.

### Reference basis

- ECMA-376 Part 1, sections 17.7.2 and 17.7.3, precedence and toggle properties.
- [Microsoft MS-OI29500 2.1.230](https://learn.microsoft.com/en-us/openspecs/office_standards/ms-oi29500/f7130225-2368-48f3-acae-a9d278d0fb25),
  Word's document-default parity and missing-value behavior.

Older OOXML element-level descriptions speak of toggling in style definitions.
Applying that wording independently to every `basedOn` node would be incorrect
for this implementation's modern Word style-level policy. This stage does not
claim certification against every Microsoft Word version or external reader.

## Validation

- New regression suite: `tests/main/ooxml-style-inheritance.test.ts`.
  Twenty tests cover every modeled flag, both document-default values,
  absent/false/true paragraph and character combinations, nearest ancestors,
  table conditional precedence, direct overrides, complex scripts,
  Strict/alternate-prefix XML, invalid types, source bytes, and body
  edit/save/reopen.
- Before implementation: 18 new failures reproduced, two cases already passed.
- Focused integration: 160 tests in 15 files passed. One prior story preview
  expectation encoded last-wins behavior; it now checks the correct normal
  weight/style and verifies that direct bold/italic still override absolutely.
- All four TypeScript configurations and the production build passed.
- Built-app proof harness: `scripts/style-inheritance-electron-smoke.mjs`.
  It verifies actual computed fonts in source-owned story preview, direct
  overrides, canonical isolation, exact no-op archives, body text save without
  style/header flattening, and fresh-profile restart.
- Full suite: **3,812 tests / 336 files passed**, plus **6 isolated Git-history
  tests**, for **3,818 tests / 337 files**. The first isolated history run hit a
  60-second command budget; the rerun with a sufficient budget passed.
- Native evidence: `tmp/style-inheritance-native-OpQ1si/report.json` reports
  `passed: true` and `closedNormally: true`. Actual computed header fonts were
  400/normal for combined style toggles, 700/italic for direct on, and
  400/normal for direct off. Before/after screenshots accompany the report.
  Exact no-op bytes, style/header/unrelated-part preservation, unflattened body
  run XML, and fresh-profile reopen all passed. SQLite was restored to its Node
  ABI afterward. External Word visual parity was not tested.

## Reproduction

```powershell
node node_modules/vitest/vitest.mjs run ooxml-style ooxml-expanded-styles ooxml-story-preview theme-script expanded-stories-rich --maxWorkers=2
npm run typecheck
npm run build
npm run rebuild:electron
node scripts/style-inheritance-electron-smoke.mjs
npm run rebuild:node
```

The final command restores SQLite's Node ABI for repository tests. Smoke apps
use isolated profiles and close normally.

## Remaining stages

1. Further inheritance coverage: broader compound-property merging and reset
   rules, default-character-style applicability, and additional property
   families. The new type and toggle checks do not establish universal
   inheritance support.
2. Themes: further DrawingML color choices/transforms, font selection and
   settings interactions beyond the already supported bounded adapters.
3. Lists: numbering-style link graphs, richer compound-level inheritance,
   override/restart/continuation combinations and unsupported label semantics.

These remain separate source-backed expansions with explicit refusal boundaries.
No theme/list authoring or unsupported story/body context was silently enabled
by this resolver correction. Release/installer validation and external
Word/font/printer parity remain outside this stage.
