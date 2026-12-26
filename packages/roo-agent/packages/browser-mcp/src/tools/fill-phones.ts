/**
 * Other ways to write one phone number, for a box that does not take it as
 * the source wrote it.
 */

/** The "(0)" of "+44 (0)20 ..." is only dialled without the country code. */
const TRUNK_ZERO = /^(\(?(?:\+|00)?\d{1,3}\)?[\s.-]*)\(0\)/
/** An extension, a second number or a remark starts here. */
const REST = /[/,;|#]|\p{L}/gu
/** Fewer digits are the start of a number: "030/1234567", "Tel. 555...". */
const LEAST_DIGITS = 7
/** The longest number of the international numbering plan (E.164). */
const MOST_DIGITS = 15

const digitsOf = (text: string) => text.replace(/\D/g, '')

/** The first number of a text, without its extension. */
function firstNumber(text: string): string {
  for (const { index } of text.matchAll(REST)) {
    const head = text.slice(0, index)
    if (digitsOf(head).length >= LEAST_DIGITS)
      return head.replace(/[\s(+-]+$/, '')
  }
  return text
}

/**
 * Phone variants from most to least faithful; the first that a box accepts
 * wins. Text that is not one number has no other variant.
 */
export function phoneVariants(value: string): string[] {
  const trimmed = value.trim()
  const number = firstNumber(trimmed).replace(TRUNK_ZERO, '$1')
  const compact = number.replace(/[\s()./-]/g, '')
  const digits = digitsOf(number)
  if (digits.replace(/^00/, '').length > MOST_DIGITS) return [trimmed]
  return [...new Set([trimmed, number, compact, digits])]
}
