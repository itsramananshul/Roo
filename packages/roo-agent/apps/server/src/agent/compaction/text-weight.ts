/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Characters per token of ordinary text. The AI SDK compaction guide suggests
 * 4, but browser transcripts are dense with markup and JSON tool arguments,
 * which tokenize closer to 3 characters per token.
 */
export const CHARS_PER_TOKEN = 3

type Kind = 'space' | 'newline' | 'letter' | 'capital' | 'digit' | 'mark'

function kindOf(code: number): Kind {
  if (code >= 97 && code <= 122) return 'letter'
  if (code === 10) return 'newline'
  if (code <= 32) return 'space'
  if (code >= 48 && code <= 57) return 'digit'
  if (code >= 65 && code <= 90) return 'capital'
  // Accented letters belong to the word they are in.
  return code >= 0xc0 ? 'letter' : 'mark'
}

/**
 * Tokens the next character of a Latin text adds: about one for a word and more
 * for a long one, one for three digits, and one for a punctuation mark or line
 * break. `run` counts the characters of its kind up to and including it.
 */
function latinTokens(kind: Kind, run: number): number {
  switch (kind) {
    case 'letter':
    case 'capital':
      return run === 1 ? 1 : run > 6 ? 1 / 6 : 0
    case 'digit':
      return run % 3 === 1 ? 1 : 0
    case 'mark':
      return run === 1 ? 1 : 0.5
    case 'newline':
      return run === 1 ? 1 : 0
    case 'space':
      return 0
  }
}

/**
 * The length of a text in characters of ordinary text that take as many tokens:
 * its own length, or more when it is denser, as other scripts, page snapshots,
 * links and tables are.
 *
 * Tokenizers were made for Latin text: a Chinese, Japanese, Korean, Hindi or
 * Thai character takes up to a whole token, a Cyrillic, Greek, Hebrew or
 * Arabic one up to half. Erring high only compacts a little early; erring low
 * sends a prompt the provider refuses.
 */
export function textWeight(text: string): number {
  let length = 0
  let tokens = 0
  let run = 0
  let previous: Kind | undefined
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0x370) {
      const weight = code < 0x900 ? 1.5 : 3
      length += weight
      tokens += weight / CHARS_PER_TOKEN
      previous = undefined
      continue
    }
    const kind = kindOf(code)
    const continues =
      kind === previous || (kind === 'letter' && previous === 'capital')
    run = continues ? run + 1 : 1
    length += 1
    tokens += latinTokens(kind, run)
    previous = kind
  }
  return Math.max(length, Math.ceil(tokens) * CHARS_PER_TOKEN)
}

/** How much to cut off the end of a text to take `weight` off, at most `max`. */
export function cutForWeight(
  text: string,
  weight: number,
  max: number,
): { cut: number; freed: number } {
  const total = textWeight(text)
  const freedBy = (cut: number) =>
    total - textWeight(text.slice(0, text.length - cut))
  // A longer cut never frees less, so the shortest that does can be bisected.
  let low = 0
  let high = Math.max(0, max)
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (freedBy(middle) >= weight) high = middle
    else low = middle + 1
  }
  return { cut: low, freed: freedBy(low) }
}
