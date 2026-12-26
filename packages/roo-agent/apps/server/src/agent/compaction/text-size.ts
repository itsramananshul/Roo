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

type Kind =
  | 'space'
  | 'newline'
  | 'lower'
  | 'upper'
  | 'digit'
  | 'mark'
  | 'wide'
  | 'other'

function kindOf(code: number): Kind {
  if (code >= 97 && code <= 122) return 'lower'
  if (code === 10) return 'newline'
  if (code <= 32) return 'space'
  if (code >= 48 && code <= 57) return 'digit'
  if (code >= 65 && code <= 90) return 'upper'
  if (code < 128) return 'mark'
  return code >= 0x2e80 ? 'wide' : 'other'
}

/**
 * Tokens of a text by what it is made of: words, groups of three digits,
 * punctuation, line breaks, and about one token for each Chinese, Japanese or
 * Korean character. Within about 25% of real tokenizers on page snapshots,
 * tables, links and prose, where a fixed rate is off by up to three times.
 */
export function countTextTokens(text: string): number {
  let tokens = 0
  let run = 0
  let previous: Kind = 'space'
  for (let i = 0; i < text.length; i++) {
    const kind = kindOf(text.charCodeAt(i))
    const continues =
      kind === previous || (kind === 'lower' && previous === 'upper')
    run = continues ? run + 1 : 1
    switch (kind) {
      case 'lower':
      case 'upper':
        tokens += run === 1 ? 1 : run > 6 ? 1 / 6 : 0
        break
      case 'digit':
        tokens += run % 3 === 1 ? 1 : 0
        break
      case 'mark':
        tokens += run === 1 ? 1 : 0.5
        break
      case 'newline':
        tokens += run === 1 ? 1 : 0
        break
      case 'wide':
        tokens += 1
        break
      case 'other':
        tokens += 0.5
        break
    }
    previous = kind
  }
  return Math.ceil(tokens)
}

/**
 * Length of a text for the token estimate: its characters, or more when it
 * packs more tokens than CHARS_PER_TOKEN assumes, as page snapshots, links,
 * tables and Japanese or Chinese do.
 */
export function textSize(text: string): number {
  return Math.max(text.length, countTextTokens(text) * CHARS_PER_TOKEN)
}
