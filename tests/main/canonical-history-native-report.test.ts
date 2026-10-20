import { describe, expect, it } from 'vitest'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { isCanonicalHistoryContent } from '../../src/main/canonical-history-content'

/**
 * Exact failing pair captured from the native combined note/field review run
 * (`report.model` and `report.editorHtml` of the harness report below), where the
 * auto-recorded commit failed with "Canonical version snapshot does not match
 * the editor content":
 *
 * C:\Users\sims\AppData\Local\Temp\lexicon-numbering-layout-5AnVmk\report.json
 *
 * The editor HTML is the DOM/CSSOM serialization of this model: the page-break
 * div carries `contenteditable="false"` before a CSSOM-authored `style`
 * attribute, and that style is rewritten from `page-break-after: always` to
 * `break-after: page;`. Everything else — structure, attributes, text,
 * footnotes, story fields and the document attrs — is byte-identical, so the
 * pair must be accepted while any substantive drift is still rejected.
 */
const nativeReportModel = {
    "type": "doc",
    "attrs": {
      "schemaVersion": null,
      "generator": null,
      "sourceFormat": null,
      "wordPageLayout": null,
      "wordStories": {
        "version": 1,
        "stories": [
          {
            "kind": "footer",
            "variant": "default",
            "relationshipId": "f",
            "partName": "word/footer1.xml",
            "checksum": "sha256:3ae958f6863ed4ae33062f709472bf0c42488490745a60eb98df4f3aba77889d",
            "model": {
              "type": "doc",
              "content": [
                {
                  "type": "paragraph",
                  "attrs": {
                    "blockId": "story-block-1"
                  },
                  "content": [
                    {
                      "type": "text",
                      "text": "PAGE_TOKEN "
                    },
                    {
                      "type": "wordField",
                      "attrs": {
                        "kind": "page",
                        "cached": "STALEPAGE",
                        "form": "simple"
                      }
                    }
                  ]
                },
                {
                  "type": "paragraph",
                  "attrs": {
                    "blockId": "story-block-2"
                  },
                  "content": [
                    {
                      "type": "text",
                      "text": "COUNT_TOKEN "
                    },
                    {
                      "type": "wordField",
                      "attrs": {
                        "kind": "numPages",
                        "cached": "99",
                        "form": "simple"
                      }
                    }
                  ]
                },
                {
                  "type": "paragraph",
                  "attrs": {
                    "blockId": "story-block-3"
                  },
                  "content": [
                    {
                      "type": "wordField",
                      "attrs": {
                        "kind": "toc",
                        "levels": {
                          "from": 1,
                          "to": 3
                        },
                        "cached": "ChapterOne\t1-IVChapterTwo\t2-VI",
                        "form": "simple"
                      }
                    }
                  ]
                }
              ]
            }
          }
        ],
        "evenAndOddHeaders": false
      },
      "wordSections": {
        "version": 1,
        "sections": [
          {
            "version": 1,
            "layout": {
              "version": 1,
              "width": 12240,
              "height": 15840,
              "top": 2160,
              "right": 1440,
              "bottom": 2160,
              "left": 1440,
              "header": 360,
              "footer": 360
            },
            "stories": [
              {
                "kind": "footer",
                "variant": "default",
                "target": "word/footer1.xml"
              }
            ],
            "pageNumbering": {
              "format": "upperRoman",
              "start": 4
            },
            "pageNumberingOpaque": true,
            "pageNumberingChapter": {
              "style": 1,
              "separator": "hyphen"
            },
            "anchor": 5
          },
          {
            "version": 1,
            "layout": {
              "version": 1,
              "width": 12240,
              "height": 15840,
              "top": 2160,
              "right": 1440,
              "bottom": 2160,
              "left": 1440,
              "header": 360,
              "footer": 360
            },
            "pageNumbering": {
              "format": "upperRoman"
            },
            "pageNumberingOpaque": true,
            "pageNumberingChapter": {
              "style": 1,
              "separator": "hyphen"
            },
            "anchor": -1
          }
        ]
      },
      "wordStyles": {
        "version": 1,
        "checksum": "sha256:448a54510ac180ce9e7fadc2d756fabf94e7f4fdcc29252b7dc2898875ead1c0",
        "defaultParagraphStyleId": null,
        "defaultCharacterStyleId": null,
        "styles": [
          {
            "styleId": "Heading1",
            "type": "paragraph",
            "name": "heading 1",
            "basedOn": null,
            "next": null,
            "link": null,
            "isDefault": false
          },
          {
            "styleId": "Chapter",
            "type": "paragraph",
            "name": null,
            "basedOn": "Heading1",
            "next": null,
            "link": null,
            "isDefault": false
          }
        ]
      },
      "wordNotes": {
        "version": 1,
        "footnotes": {
          "partName": "word/footnotes.xml",
          "checksum": "sha256:75ae44d040a91148418a573da81726b5c1688b33dfdd7b7e95e647ce5c428bfc",
          "notes": [
            {
              "id": "fn-word-footnote-1",
              "noteId": 1
            },
            {
              "id": "fn-word-footnote-2",
              "noteId": 2
            },
            {
              "id": "fn-word-footnote-3",
              "noteId": 3
            },
            {
              "id": "fn-word-footnote-4",
              "noteId": 4
            }
          ]
        }
      },
      "wordAnnotations": null,
      "wordFields": null,
      "wordStyleAssets": {
        "version": 1,
        "numbering": {
          "version": 1,
          "checksum": "sha256:3a05e21302a3ebe9420dff98d95202ad155cd9149fc5e8070119058ecf999d38",
          "abstracts": [
            {
              "abstractNumId": 0,
              "multiLevelType": null,
              "styleLink": null,
              "levels": [
                {
                  "ilvl": 0,
                  "start": 1,
                  "numFmt": "decimal",
                  "lvlText": "%1.",
                  "suffix": null,
                  "isLgl": false,
                  "restart": null,
                  "pStyle": null,
                  "indent": null
                }
              ]
            }
          ],
          "nums": [
            {
              "numId": 1,
              "abstractNumId": 0,
              "overrides": []
            }
          ]
        },
        "theme": null
      },
      "wordStoryFields": {
        "version": 1,
        "stories": [
          {
            "scope": {
              "scope": "story",
              "kind": "footer",
              "variant": "default",
              "partName": "word/footer1.xml"
            },
            "blockIds": [
              "story-footer-default-block-1",
              "story-footer-default-block-2",
              "story-footer-default-block-3"
            ],
            "fields": {
              "version": 1,
              "fields": [
                {
                  "id": "field-1",
                  "kind": "page",
                  "form": "simple",
                  "instruction": "PAGE",
                  "cached": "STALEPAGE",
                  "readOnly": false,
                  "anchor": {
                    "blockId": "story-footer-default-block-1",
                    "start": 11,
                    "end": 11
                  }
                },
                {
                  "id": "field-2",
                  "kind": "numPages",
                  "form": "simple",
                  "instruction": "NUMPAGES",
                  "cached": "99",
                  "readOnly": false,
                  "anchor": {
                    "blockId": "story-footer-default-block-2",
                    "start": 12,
                    "end": 12
                  }
                },
                {
                  "id": "field-3",
                  "kind": "toc",
                  "form": "simple",
                  "instruction": "TOC \\o \"1-3\" \\z \\u",
                  "cached": "ChapterOne\t1-IVChapterTwo\t2-VI",
                  "readOnly": false,
                  "anchor": {
                    "blockId": "story-footer-default-block-3",
                    "start": 0,
                    "end": 0
                  }
                }
              ]
            }
          }
        ]
      }
    },
    "content": [
      {
        "type": "paragraph",
        "attrs": {
          "textAlign": null,
          "blockId": "930f5213-027c-43b2-ac24-0b999b3fae4d",
          "styleId": null,
          "pageBreakBefore": null,
          "keepWithNext": null,
          "wordNumbering": null,
          "wordNumberingLabel": "1.",
          "wordStyleDisplay": null,
          "wordStyleId": "Chapter",
          "wordParagraphFormat": null,
          "wordBlock": 0,
          "wordImageRuns": null,
          "wordAnchorStandalone": null
        },
        "content": [
          {
            "type": "text",
            "text": "ChapterOne"
          }
        ]
      },
      {
        "type": "paragraph",
        "attrs": {
          "textAlign": null,
          "blockId": "a4466fb2-3556-44a7-b297-e42aa2fd6d43",
          "styleId": null,
          "pageBreakBefore": null,
          "keepWithNext": null,
          "wordNumbering": null,
          "wordNumberingLabel": null,
          "wordStyleDisplay": null,
          "wordStyleId": null,
          "wordParagraphFormat": null,
          "wordBlock": 1,
          "wordImageRuns": null,
          "wordAnchorStandalone": null
        },
        "content": [
          {
            "type": "text",
            "text": "BODY_A"
          },
          {
            "type": "footnoteReference",
            "attrs": {
              "id": "fn-word-footnote-1",
              "number": 1,
              "content": ""
            }
          }
        ]
      },
      {
        "type": "paragraph",
        "attrs": {
          "textAlign": null,
          "blockId": "e84ea96e-e8a0-472b-a087-488e6dcc50e2",
          "styleId": null,
          "pageBreakBefore": null,
          "keepWithNext": null,
          "wordNumbering": null,
          "wordNumberingLabel": null,
          "wordStyleDisplay": null,
          "wordStyleId": null,
          "wordParagraphFormat": null,
          "wordBlock": 2,
          "wordImageRuns": null,
          "wordAnchorStandalone": null
        },
        "content": [
          {
            "type": "text",
            "text": "BODY_B"
          },
          {
            "type": "footnoteReference",
            "attrs": {
              "id": "fn-word-footnote-2",
              "number": 2,
              "content": ""
            }
          }
        ]
      },
      {
        "type": "pageBreak",
        "attrs": {
          "blockId": "3da2a27a-fd0c-41d5-b44a-804f1ccecefb",
          "wordNumbering": null,
          "wordNumberingLabel": null,
          "wordStyleDisplay": null,
          "wordStyleId": null,
          "wordParagraphFormat": null,
          "wordBlock": 3
        }
      },
      {
        "type": "paragraph",
        "attrs": {
          "textAlign": null,
          "blockId": "f7af92f9-d03e-426c-8b09-8cf2c1adbe5f",
          "styleId": null,
          "pageBreakBefore": null,
          "keepWithNext": null,
          "wordNumbering": null,
          "wordNumberingLabel": null,
          "wordStyleDisplay": null,
          "wordStyleId": null,
          "wordParagraphFormat": null,
          "wordBlock": 4,
          "wordImageRuns": null,
          "wordAnchorStandalone": null
        },
        "content": [
          {
            "type": "text",
            "text": "BODY_C"
          },
          {
            "type": "footnoteReference",
            "attrs": {
              "id": "fn-word-footnote-3",
              "number": 3,
              "content": ""
            }
          }
        ]
      },
      {
        "type": "paragraph",
        "attrs": {
          "textAlign": null,
          "blockId": "c7948fe9-620f-4904-bbe6-ac23448061b9",
          "styleId": null,
          "pageBreakBefore": null,
          "keepWithNext": null,
          "wordNumbering": null,
          "wordNumberingLabel": null,
          "wordStyleDisplay": null,
          "wordStyleId": null,
          "wordParagraphFormat": null,
          "wordBlock": 5,
          "wordImageRuns": null,
          "wordAnchorStandalone": null
        }
      },
      {
        "type": "paragraph",
        "attrs": {
          "textAlign": null,
          "blockId": "47f69ec8-7de1-4b25-b016-e25fa3f7e6d0",
          "styleId": null,
          "pageBreakBefore": null,
          "keepWithNext": null,
          "wordNumbering": null,
          "wordNumberingLabel": "2.",
          "wordStyleDisplay": null,
          "wordStyleId": "Chapter",
          "wordParagraphFormat": null,
          "wordBlock": 6,
          "wordImageRuns": null,
          "wordAnchorStandalone": null
        },
        "content": [
          {
            "type": "text",
            "text": "ChapterTwo"
          }
        ]
      },
      {
        "type": "paragraph",
        "attrs": {
          "textAlign": null,
          "blockId": "0d7914f7-aacf-404b-a9e6-e453f5aad768",
          "styleId": null,
          "pageBreakBefore": null,
          "keepWithNext": null,
          "wordNumbering": null,
          "wordNumberingLabel": null,
          "wordStyleDisplay": null,
          "wordStyleId": null,
          "wordParagraphFormat": null,
          "wordBlock": 7,
          "wordImageRuns": null,
          "wordAnchorStandalone": null
        },
        "content": [
          {
            "type": "text",
            "text": "BODY_D"
          },
          {
            "type": "footnoteReference",
            "attrs": {
              "id": "fn-word-footnote-4",
              "number": 4,
              "content": ""
            }
          }
        ]
      },
      {
        "type": "footnoteContent",
        "attrs": {
          "blockId": "c841980f-af35-4469-b761-286dec55aab7",
          "id": "fn-word-footnote-1",
          "number": 1,
          "notePart": 0
        },
        "content": [
          {
            "type": "text",
            "text": "NOTE_1"
          }
        ]
      },
      {
        "type": "footnoteContent",
        "attrs": {
          "blockId": "ee0994d8-07c7-4d15-90bc-11d07a977619",
          "id": "fn-word-footnote-2",
          "number": 2,
          "notePart": 0
        },
        "content": [
          {
            "type": "text",
            "text": "NOTE_2"
          }
        ]
      },
      {
        "type": "footnoteContent",
        "attrs": {
          "blockId": "b2b119e7-2519-4e45-a025-b254092e1e96",
          "id": "fn-word-footnote-3",
          "number": 3,
          "notePart": 0
        },
        "content": [
          {
            "type": "text",
            "text": "NOTE_3"
          }
        ]
      },
      {
        "type": "footnoteContent",
        "attrs": {
          "blockId": "df89118f-deb4-42e2-aa90-fe43eada07ce",
          "id": "fn-word-footnote-4",
          "number": 4,
          "notePart": 0
        },
        "content": [
          {
            "type": "text",
            "text": "NOTE_4"
          }
        ]
      }
    ]
  }

const nativeReportEditorHtml = `<p data-block-id="930f5213-027c-43b2-ac24-0b999b3fae4d" data-numbering-label="1." data-word-numbering="inherited" data-word-style="Chapter" data-word-block="0">ChapterOne</p><p data-block-id="a4466fb2-3556-44a7-b297-e42aa2fd6d43" data-word-block="1">BODY_A<footnote-reference id="fn-word-footnote-1" number="1" content=""></footnote-reference></p><p data-block-id="e84ea96e-e8a0-472b-a087-488e6dcc50e2" data-word-block="2">BODY_B<footnote-reference id="fn-word-footnote-2" number="2" content=""></footnote-reference></p><div data-block-id="3da2a27a-fd0c-41d5-b44a-804f1ccecefb" data-word-block="3" data-page-break="true" contenteditable="false" style="break-after: page;">--- Page Break ---</div><p data-block-id="f7af92f9-d03e-426c-8b09-8cf2c1adbe5f" data-word-block="4">BODY_C<footnote-reference id="fn-word-footnote-3" number="3" content=""></footnote-reference></p><p data-block-id="c7948fe9-620f-4904-bbe6-ac23448061b9" data-word-block="5"></p><p data-block-id="47f69ec8-7de1-4b25-b016-e25fa3f7e6d0" data-numbering-label="2." data-word-numbering="inherited" data-word-style="Chapter" data-word-block="6">ChapterTwo</p><p data-block-id="0d7914f7-aacf-404b-a9e6-e453f5aad768" data-word-block="7">BODY_D<footnote-reference id="fn-word-footnote-4" number="4" content=""></footnote-reference></p><div class="footnote-content" data-footnote-id="fn-word-footnote-1" data-block-id="c841980f-af35-4469-b761-286dec55aab7" id="fn-word-footnote-1" number="1">NOTE_1</div><div class="footnote-content" data-footnote-id="fn-word-footnote-2" data-block-id="ee0994d8-07c7-4d15-90bc-11d07a977619" id="fn-word-footnote-2" number="2">NOTE_2</div><div class="footnote-content" data-footnote-id="fn-word-footnote-3" data-block-id="b2b119e7-2519-4e45-a025-b254092e1e96" id="fn-word-footnote-3" number="3">NOTE_3</div><div class="footnote-content" data-footnote-id="fn-word-footnote-4" data-block-id="df89118f-deb4-42e2-aa90-fe43eada07ce" id="fn-word-footnote-4" number="4">NOTE_4</div>`

describe('native canonical history regression', () => {
  it('projects the captured model with the authored page-break style', () => {
    const projection = canonicalModelHTML(nativeReportModel)
    expect(projection).toContain('style="page-break-after: always" contenteditable="false"')
    expect(projection).not.toBe(nativeReportEditorHtml)
    expect(nativeReportEditorHtml).toContain('contenteditable="false" style="break-after: page;"')
  })

  it('accepts the editor HTML the native review recorded', () => {
    expect(isCanonicalHistoryContent(nativeReportModel, nativeReportEditorHtml)).toBe(true)
  })

  it('still rejects drift in the captured pair', () => {
    const drifted: Array<[string, string]> = [
      ['page-break style value', nativeReportEditorHtml.replace('break-after: page;', 'break-after: auto;')],
      ['page-break style removed', nativeReportEditorHtml.replace(' style="break-after: page;"', '')],
      ['footnote text', nativeReportEditorHtml.replace('NOTE_1', 'NOTE_X')],
      ['block identity', nativeReportEditorHtml.replace('f7af92f9-d03e-426c-8b09-8cf2c1adbe5f', 'f7af92f9-d03e-426c-8b09-8cf2c1adbe50')],
      ['numbered heading label', nativeReportEditorHtml.replace('data-numbering-label="2."', 'data-numbering-label="3."')],
      ['style display', nativeReportEditorHtml.replace('data-word-style="Chapter"', 'data-word-style="Body"')],
      ['added node', nativeReportEditorHtml + '<p>Extra</p>'],
      ['removed node', nativeReportEditorHtml.replace(/<div class="footnote-content" data-footnote-id="fn-word-footnote-4"[^>]*>NOTE_4<\/div>/, '')]
    ]
    for (const [name, content] of drifted) {
      expect(content, name).not.toBe(nativeReportEditorHtml)
      expect(isCanonicalHistoryContent(nativeReportModel, content), name).toBe(false)
    }
  })
})
