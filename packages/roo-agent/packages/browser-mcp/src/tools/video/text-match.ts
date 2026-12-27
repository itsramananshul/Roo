/**
 * Small text tools shared by the `video` timeline actions: word tokens with
 * a light stemmer (so "dilution" finds "dilute" and "diluted"), phrase
 * search over timed tokens, text similarity for de-duplicating slides, and
 * lexical cohesion for spotting topic shifts. Language-neutral where it can
 * be: anything that is not Latin script is matched on its normalized form.
 */

const STOPWORDS = new Set(
  `a about above after again against all am an and any are as at be because been before being below between both but by can could did do does doing down during each few for from further had has have having he her here hers herself him himself his how i if in into is it its itself just let me more most my myself no nor not now of off on once only or other our ours ourselves out over own same she should so some such than that the their theirs them themselves then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours yourself yourselves okay ok yeah uh um like really right so well also gonna get got going go one two thing things kind sort lot`.split(
    /\s+/,
  ),
)

/** Lower case, accents and punctuation removed, spaces collapsed. */
export function normalizeText(text: string): string {
  return (
    text
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      // Chinese and Japanese are written without spaces between words:
      // one token per character lets a phrase match inside a sentence.
      .replace(
        /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu,
        ' $& ',
      )
      .replace(/\s+/g, ' ')
      .trim()
  )
}

const SUFFIXES = [
  'ational',
  'ations',
  'ation',
  'ings',
  'ing',
  'ions',
  'ion',
  'ies',
  'ied',
  'ers',
  'er',
  'ed',
  'es',
  'ly',
  's',
  'e',
]

/**
 * A crude stem: common English endings are cut while at least four letters
 * remain. Good enough to line up a spoken word with the word the agent asked
 * about; it never needs to be a real stem.
 */
export function stem(word: string): string {
  if (!/^[a-z]+$/.test(word) || word.length <= 4) return word
  for (const suffix of SUFFIXES) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 4) {
      return word.slice(0, -suffix.length)
    }
  }
  return word
}

export function tokens(text: string): string[] {
  const normalized = normalizeText(text)
  return normalized ? normalized.split(' ') : []
}

const CJK_TERM = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u

/** Stemmed tokens without stopwords, for similarity and topics. */
export function contentTerms(text: string): string[] {
  return tokens(text)
    .filter(
      (token) =>
        (token.length > 1 || CJK_TERM.test(token)) && !STOPWORDS.has(token),
    )
    .map(stem)
}

/** Levenshtein distance; anything past `limit` is reported as limit + 1. */
export function editDistance(a: string, b: string, limit = 2): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      const value = Math.min(
        (previous[j] as number) + 1,
        (current[j - 1] as number) + 1,
        (previous[j - 1] as number) + cost,
      )
      current.push(value)
      rowMin = Math.min(rowMin, value)
    }
    if (rowMin > limit) return limit + 1
    previous = current
  }
  return Math.min(previous[b.length] as number, limit + 1)
}

/**
 * Whether a recognized word is probably the wanted one misheard or spelled
 * another way (names and terms: "Belman" for "Bellman", "Dykstra" for
 * "Dijkstra"): five or more letters, the same first letter, and one edit
 * apart (two from eight letters on).
 */
export function soundsAlike(heard: string, wanted: string): boolean {
  if (heard === wanted) return true
  if (heard.length < 5 || wanted.length < 5) return false
  if (heard[0] !== wanted[0] || /\d/.test(heard + wanted)) return false
  const limit = Math.max(heard.length, wanted.length) >= 8 ? 2 : 1
  return editDistance(heard, wanted, limit) <= limit
}

/**
 * Where `query` occurs in `haystack` (both token lists, stemmed): start
 * indexes of every run of consecutive tokens matching the query's tokens.
 * `fuzzy` also accepts words that sound alike (speech recognition output).
 */
export function findTokenRuns(
  haystack: string[],
  query: string[],
  options: { fuzzy?: boolean } = {},
): number[] {
  if (query.length === 0) return []
  const want = query.map(stem)
  const have = haystack.map(stem)
  const same = (a: string, b: string) =>
    a === b || (options.fuzzy === true && soundsAlike(a, b))
  const hits: number[] = []
  for (let i = 0; i + want.length <= have.length; i++) {
    let ok = true
    for (let j = 0; j < want.length; j++) {
      if (!same(have[i + j] as string, want[j] as string)) {
        ok = false
        break
      }
    }
    if (ok) hits.push(i)
  }
  return hits
}

/** True when the phrase occurs in the text (token-wise, stemmed). */
export function containsPhrase(text: string, phrase: string): boolean {
  return findTokenRuns(tokens(text), tokens(phrase)).length > 0
}

/**
 * How alike two texts are, 0..1: the share of the smaller text's terms that
 * the other has too. 1 for identical text and for a slide that only grew
 * (a bullet added), which is what slide de-duplication wants.
 */
export function textContainment(a: string, b: string): number {
  const ta = new Set(tokens(a))
  const tb = new Set(tokens(b))
  if (ta.size === 0 && tb.size === 0) return 1
  if (ta.size === 0 || tb.size === 0) return 0
  const [small, large] = ta.size <= tb.size ? [ta, tb] : [tb, ta]
  let shared = 0
  for (const token of small) if (large.has(token)) shared++
  return shared / small.size
}

/** Jaccard similarity of the two texts' token sets, 0..1. */
export function textSimilarity(a: string, b: string): number {
  const ta = new Set(tokens(a))
  const tb = new Set(tokens(b))
  if (ta.size === 0 && tb.size === 0) return 1
  let shared = 0
  for (const token of ta) if (tb.has(token)) shared++
  const union = ta.size + tb.size - shared
  return union === 0 ? 0 : shared / union
}

function counts(terms: string[]): Map<string, number> {
  const map = new Map<string, number>()
  for (const term of terms) map.set(term, (map.get(term) ?? 0) + 1)
  return map
}

/** Cosine similarity of two term-frequency bags, 0..1. */
export function cosineSimilarity(a: string[], b: string[]): number {
  const ca = counts(a)
  const cb = counts(b)
  let dot = 0
  let na = 0
  let nb = 0
  for (const [term, n] of ca) {
    na += n * n
    dot += n * (cb.get(term) ?? 0)
  }
  for (const n of cb.values()) nb += n * n
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb)
}

/**
 * The terms that stand out in `text` against the whole `corpus` (tf-idf with
 * the corpus split into `documents`), most distinctive first.
 */
export function keyTerms(
  text: string,
  documents: string[],
  limit = 6,
): string[] {
  const docTerms = documents.map((doc) => new Set(contentTerms(doc)))
  // Report the most common surface form of each stem.
  const surface = new Map<string, Map<string, number>>()
  for (const token of tokens(text)) {
    if ((token.length < 3 && !CJK_TERM.test(token)) || STOPWORDS.has(token))
      continue
    const key = stem(token)
    const forms = surface.get(key) ?? new Map<string, number>()
    forms.set(token, (forms.get(token) ?? 0) + 1)
    surface.set(key, forms)
  }
  const scored = [...counts(contentTerms(text))]
    .filter(
      ([term]) =>
        (term.length >= 3 || CJK_TERM.test(term)) && !/^\d+$/.test(term),
    )
    .map(([term, tf]) => {
      const df = docTerms.filter((doc) => doc.has(term)).length
      return {
        term,
        score: tf * Math.log((1 + documents.length) / (1 + df)),
      }
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map(({ term }) => {
    const forms = surface.get(term)
    if (!forms) return term
    return [...forms].sort((a, b) => b[1] - a[1])[0]?.[0] ?? term
  })
}
