/** Whether a control has exactly the name that a `find` query asks for. */

/** One reading of the query as a name, from the whole query down to its core. */
export interface NameForm {
  literal: string
  normalized: string
  words: number
  /** A word such as "button" or "select" was taken off to get this form. */
  roleWordRemoved: boolean
}

export interface ExactName {
  /** Signs are the same too, not only letters and digits. */
  literal: boolean
  words: number
  roleWordRemoved: boolean
}

interface QueryWords {
  normalize: (text: string) => string
  /** Words that say what to do or point at something ("click", "the"). */
  isLeadIn: (word: string) => boolean
  isRoleWord: (word: string) => boolean
}

/** Lower-cased and without accents, but with small words and signs kept. */
function literalText(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
}

/** The names a query can mean, longest first. */
export function nameForms(query: string, words: QueryWords): NameForm[] {
  const forms: NameForm[] = []
  const add = (parts: string[], roleWordRemoved: boolean) => {
    const literal = parts.join(' ')
    forms.push({
      literal,
      normalized: words.normalize(literal),
      words: parts.length,
      roleWordRemoved,
    })
  }
  let rest = literalText(query).split(' ')
  add(rest, false)
  while (rest.length > 1 && words.isLeadIn(rest[0] as string)) {
    rest = rest.slice(1)
    add(rest, false)
  }
  let end = rest
  while (end.length > 1 && words.isRoleWord(end.at(-1) as string)) {
    end = end.slice(0, -1)
    add(end, true)
  }
  let start = rest
  while (start.length > 1 && words.isRoleWord(start[0] as string)) {
    start = start.slice(1)
    add(start, true)
  }
  return forms
}

/** The longest form of the query that is this name, if there is one. */
export function exactName(
  forms: readonly NameForm[],
  name: string,
  normalizedName: string,
): ExactName | undefined {
  const literal = literalText(name)
  if (!literal) return undefined
  // Signs count when they are there: "C#" is not "C++".
  const same =
    forms.find((form) => form.literal === literal) ??
    forms.find((form) => form.normalized && form.normalized === normalizedName)
  return (
    same && {
      literal: same.literal === literal,
      words: same.words,
      roleWordRemoved: same.roleWordRemoved,
    }
  )
}
