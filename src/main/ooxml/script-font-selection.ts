/** Bounded Unicode-script selection. Common/inherited characters stay with
 * their adjacent run; Han requires a source language or an explicit script. */
const scripts: Array<[string, RegExp]> = [
  ['Latn', new RegExp("\\p{Script=Latin}", "u")], ['Cyrl', new RegExp("\\p{Script=Cyrillic}", "u")], ['Grek', new RegExp("\\p{Script=Greek}", "u")],
  ['Arab', new RegExp("\\p{Script=Arabic}", "u")], ['Hebr', new RegExp("\\p{Script=Hebrew}", "u")], ['Deva', new RegExp("\\p{Script=Devanagari}", "u")],
  ['Beng', new RegExp("\\p{Script=Bengali}", "u")], ['Guru', new RegExp("\\p{Script=Gurmukhi}", "u")], ['Gujr', new RegExp("\\p{Script=Gujarati}", "u")],
  ['Orya', new RegExp("\\p{Script=Oriya}", "u")], ['Taml', new RegExp("\\p{Script=Tamil}", "u")], ['Telu', new RegExp("\\p{Script=Telugu}", "u")],
  ['Knda', new RegExp("\\p{Script=Kannada}", "u")], ['Mlym', new RegExp("\\p{Script=Malayalam}", "u")], ['Sinh', new RegExp("\\p{Script=Sinhala}", "u")],
  ['Thai', new RegExp("\\p{Script=Thai}", "u")], ['Laoo', new RegExp("\\p{Script=Lao}", "u")], ['Tibt', new RegExp("\\p{Script=Tibetan}", "u")],
  ['Mymr', new RegExp("\\p{Script=Myanmar}", "u")], ['Geor', new RegExp("\\p{Script=Georgian}", "u")], ['Armn', new RegExp("\\p{Script=Armenian}", "u")],
  ['Ethi', new RegExp("\\p{Script=Ethiopic}", "u")], ['Khmr', new RegExp("\\p{Script=Khmer}", "u")], ['Mong', new RegExp("\\p{Script=Mongolian}", "u")],
  ['Syrc', new RegExp("\\p{Script=Syriac}", "u")], ['Thaa', new RegExp("\\p{Script=Thaana}", "u")],
  ['Cher', new RegExp("\\p{Script=Cherokee}", "u")], ['Cans', new RegExp("\\p{Script=Canadian_Aboriginal}", "u")],
  ['Jpan', new RegExp("[\\p{Script=Hiragana}\\p{Script=Katakana}]", "u")], ['Hang', new RegExp("\\p{Script=Hangul}", "u")],
  ['Bopo', new RegExp("\\p{Script=Bopomofo}", "u")], ['Hani', new RegExp("\\p{Script=Han}", "u")]
]
const strong = new RegExp("[\\p{Letter}\\p{Number}]", "u")
const common = new RegExp("\\p{Script=Common}", "u")
export interface WordScriptRun { text: string; script: string; ascii?: boolean }
export function splitWordScriptRuns(text: string, eastAsianLanguage?: string): WordScriptRun[] {
  if (text.length > 1024 * 1024) throw new Error('Script font text budget exceeded')
  let language = eastAsianLanguage?.toLowerCase()
  if (!language && new RegExp("[\\p{Script=Hiragana}\\p{Script=Katakana}]", "u").test(text)) language = 'ja'
  if (!language && new RegExp("\\p{Script=Hangul}", "u").test(text)) language = 'ko'
  const result: WordScriptRun[] = []
  let pending = ''
  for (const character of text) {
    let script = scripts.find(([, pattern]) => pattern.test(character))?.[0]
    if (!script) {
      if (strong.test(character) && !common.test(character)) throw new Error('Unmodeled Unicode script font selection')
      if (result.at(-1)?.script === 'Latn' && result.at(-1)?.ascii !== (character.charCodeAt(0) < 128)) {
        result.push({ text: character, script: 'Latn', ascii: character.charCodeAt(0) < 128 })
        continue
      }
      if (result.length) result[result.length - 1].text += character
      else pending += character
      continue
    }
    if (script === 'Hani') {
      script = language?.startsWith('ja') ? 'Jpan' : language?.startsWith('ko') ? 'Hang' :
        /^(zh-(tw|hk|mo|hant))/.test(language ?? '') ? 'Hant' :
        /^(zh-(cn|sg|hans))/.test(language ?? '') ? 'Hans' : 'Hani'
    }
    const ascii = script === 'Latn' ? character.charCodeAt(0) < 128 : undefined
    if (result.at(-1)?.script === script && result.at(-1)?.ascii === ascii) result[result.length - 1].text += character
    else result.push({ text: pending + character, script, ...(ascii === undefined ? {} : { ascii }) })
    pending = ''
  }
  if (!result.length && pending) result.push({ text: pending, script: 'Latn' })
  return result
}
export const isEastAsianScript = (script: string): boolean => ['Jpan', 'Hang', 'Hans', 'Hant', 'Hani', 'Bopo'].includes(script)
export const isComplexScript = (script: string): boolean =>
  ['Arab', 'Hebr', 'Deva', 'Beng', 'Guru', 'Gujr', 'Orya', 'Taml', 'Telu', 'Knda', 'Mlym', 'Sinh', 'Thai', 'Laoo', 'Tibt', 'Mymr', 'Khmr', 'Syrc', 'Thaa'].includes(script)
/** Scripts with right-to-left inline directionality (bidi isolation on display). */
export const isRtlScript = (script: string): boolean => ['Arab', 'Hebr', 'Syrc', 'Thaa'].includes(script)
