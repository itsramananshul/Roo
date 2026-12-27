const RTL_SCRIPT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/
const LETTER = /\p{L}/u

/** The direction of the first strong letter in the text, if there is one. */
export function textDirection(text: string): 'rtl' | 'ltr' | undefined {
  for (const character of text) {
    if (!LETTER.test(character)) continue
    return RTL_SCRIPT.test(character) ? 'rtl' : 'ltr'
  }
  return undefined
}

export function isRightToLeftText(text: string): boolean {
  return textDirection(text) === 'rtl'
}
