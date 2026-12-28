/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Message-level search over stored conversations.
 *
 * The store pre-filters rows with a pattern over the raw JSON text, which is
 * cheap but also matches JSON keys, tool payloads and base64 screenshots. This
 * module does the real work on what a person actually reads: it extracts the
 * text parts of each message, scores them against the query, and cuts a
 * snippet around the match so the panel can jump straight to that message.
 */

import type { UIMessage } from 'ai'
import { partsOf } from '../../agent/message-validation'

export interface ConversationSearchHit {
  conversationId: string
  messageId: string
  role: UIMessage['role']
  /** Text around the match, with an ellipsis where it was cut. */
  snippet: string
  /** Half-open [start, end) ranges inside `snippet` that matched a term. */
  highlights: Array<[number, number]>
  score: number
  updatedAt: number
  lastMessagedAt: number
  /** The conversation's opening request, to label the hit. */
  title?: string
}

export interface SearchableConversation {
  id: string
  messages: UIMessage[]
  updatedAt: number
  lastMessagedAt: number
}

/** A query longer than this many terms adds noise, not precision. */
const MAX_TERMS = 8
const MAX_HITS_PER_CONVERSATION = 3
const SNIPPET_CHARS = 180
const SNIPPET_LEAD_CHARS = 60
const MAX_TITLE_CHARS = 120

/** Filler words a question is made of, not what it is about. */
const FILLER_WORDS = new Set([
  'the',
  'and',
  'for',
  'you',
  'your',
  'is',
  'it',
  'to',
  'of',
  'in',
  'on',
  'at',
  'be',
  'do',
  'we',
  'my',
  'me',
  'or',
  'an',
  'as',
  'so',
  'if',
  'by',
  'up',
  'no',
  'with',
  'that',
  'this',
  'what',
  'how',
  'can',
  'please',
  'about',
  'from',
  'have',
  'are',
  'was',
  'were',
  'will',
  'would',
  'should',
  'could',
  'does',
  'did',
  'not',
  'but',
  'our',
  'its',
  'into',
  'than',
  'then',
  'them',
  'they',
  'there',
  'here',
  'when',
  'where',
])

/** Lowercase without Latin accents or the Turkish dotted I's extra mark. */
function foldText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .normalize('NFC')
}

/** Folded text plus each folded unit's index in the original string. */
function foldWithPositions(original: string): {
  folded: string
  positions: number[]
} {
  let folded = ''
  const positions: number[] = []
  let index = 0
  while (index < original.length) {
    const codePoint = original.codePointAt(index) ?? 0
    if (codePoint < 0x80) {
      folded += original.charAt(index).toLowerCase()
      positions.push(index)
      index += 1
      continue
    }
    const char = String.fromCodePoint(codePoint)
    const next = index + char.length
    const piece = foldText(char)
    for (let unit = 0; unit < piece.length; unit++) positions.push(index)
    folded += piece
    index = next
  }
  positions.push(original.length)
  return { folded, positions }
}

/** Lowercased, de-duplicated word terms; one-letter words only if alone. */
export function tokenizeSearchQuery(query: string): string[] {
  const tokens =
    foldText(query).match(
      /[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M}+#]*|\p{Extended_Pictographic}+/gu,
    ) ?? []
  const longTokens = tokens.filter((token) => token.length > 1)
  const meaningful = longTokens.length > 0 ? longTokens : tokens
  const useful = meaningful.filter((token) => !FILLER_WORDS.has(token))
  // A query of only filler words still searches for what was typed.
  return [...new Set(useful.length > 0 ? useful : meaningful)].slice(
    0,
    MAX_TERMS,
  )
}

/** Cuts to at most `maxUnits` UTF-16 units without splitting a character. */
export function truncateText(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text
  let cut = ''
  for (const char of text) {
    if (cut.length + char.length > maxUnits) break
    cut += char
  }
  return cut
}

/** What a character is compared as: `foldText`, and one form for all cases. */
function foldChar(char: string): string {
  const folded = foldText(char)
  const upper = folded.toUpperCase()
  return [...upper].length === 1 ? upper.toLowerCase() : folded
}

interface Spellings {
  /** The non-ASCII characters compared as each character. */
  of: Map<string, string>
  /** Characters not compared as exactly one, such as combining accents. */
  irregular: string
}

let spellings: Spellings | undefined

/** Built once, in a few milliseconds, from the characters themselves. */
function getSpellings(): Spellings {
  if (spellings) return spellings
  const of = new Map<string, string>()
  let irregular = ''
  // The ranges with letters that have cases or accents; not CJK or Hangul.
  for (const [from, to] of [
    [0x80, 0x33ff],
    [0xa000, 0xabff],
    [0xf900, 0x1ffff],
    [0x2f800, 0x2fa1f],
  ]) {
    for (let code = from; code <= to; code += 1) {
      const char = String.fromCodePoint(code)
      const folded = foldChar(char)
      if ([...folded].length !== 1) irregular += char
      else if (folded !== char) of.set(folded, (of.get(folded) ?? '') + char)
    }
  }
  spellings = { of, irregular }
  return spellings
}

/**
 * Tells from a chat's stored JSON whether it may hold one of the terms. It must
 * let through every chat `searchConversationMessages` finds something in, so
 * each letter stands for all its spellings: "e" also for "É". A Korean syllable
 * without its last consonant also stands for the finished ones: "하" for "한".
 * Text with combining accents is rare and always let through.
 */
export function searchPrefilter(terms: readonly string[]): RegExp {
  const { of, irregular } = getSpellings()
  const anySpelling = (char: string) => {
    if (isOpenHangulSyllable(char)) {
      const finished = String.fromCharCode(char.charCodeAt(0) + 27)
      return `[${char}-${finished}]`
    }
    const folded = foldChar(char)
    const upper = folded.toUpperCase()
    const cases = [...upper].length === 1 ? upper : ''
    return `[${escapeRegExp(char + folded + cases)}${of.get(folded) ?? ''}]`
  }
  const patterns = terms.flatMap((term) =>
    // Stored text is not normalised, so a term is tried in both forms.
    [...new Set([term, term.normalize('NFD')])].map((form) =>
      [...form].map(anySpelling).join(''),
    ),
  )
  return new RegExp([...patterns, `[${irregular}]`].join('|'), 'u')
}

/** A Korean syllable that can still take a last consonant, such as "하". */
function isOpenHangulSyllable(char: string): boolean {
  // Each such syllable is followed by its 27 forms with a last consonant.
  return /[가-힣]/.test(char) && (char.charCodeAt(0) - 0xac00) % 28 === 0
}

/** The human-readable text of a message: its text parts, in order. */
export function extractMessageText(message: UIMessage): string {
  return partsOf(message)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim()
}

const SERVER_NOTE_FLAGS = [
  'runResumed',
  'turnContinued',
  'accessModeChanged',
  'goalContinued',
] as const

/**
 * What the user actually said, or '' for a note the server wrote itself.
 * A resume note can carry the user's unmatched request in its metadata.
 */
function searchableMessageText(message: UIMessage): string {
  const metadata = message.metadata as Record<string, unknown> | undefined
  if (
    message.role === 'user' &&
    metadata &&
    SERVER_NOTE_FLAGS.some((flag) => metadata[flag] === true)
  ) {
    const request = metadata.request
    return typeof request === 'string'
      ? request.replace(/\s+/g, ' ').trim().normalize('NFC')
      : ''
  }
  return extractMessageText(message)
}

/**
 * Scores every message of every candidate and returns the best hits.
 *
 * Coverage dominates (a message containing every term beats one repeating a
 * single term), then an exact phrase bonus, then occurrence count and
 * word-start matches; recency breaks ties. At most three hits come from one
 * conversation so a single long thread cannot fill the list.
 */
export function searchConversationMessages(
  conversations: Iterable<SearchableConversation>,
  query: string,
  limit: number,
): ConversationSearchHit[] {
  const terms = tokenizeSearchQuery(query)
  if (terms.length === 0 || limit <= 0) return []
  const phrase = foldText(query.trim()).replace(/\s+/g, ' ')
  const termPatterns = terms.map(
    (term) => new RegExp(escapeRegExp(term), 'giu'),
  )
  const wordStartPatterns = terms.map(
    (term) =>
      new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])${escapeRegExp(term)}`, 'giu'),
  )

  const hits: ConversationSearchHit[] = []
  for (const conversation of conversations) {
    const title = conversationTitle(conversation.messages)
    const perConversation: ConversationSearchHit[] = []
    for (const message of conversation.messages) {
      if (message.role === 'system') continue
      const text = searchableMessageText(message)
      if (!text) continue
      const folded = foldWithPositions(text)
      const score = scoreText(
        folded.folded,
        terms.length,
        phrase,
        termPatterns,
        wordStartPatterns,
      )
      if (score <= 0) continue
      const { snippet, highlights } = buildSnippet(
        text,
        folded,
        phrase,
        termPatterns,
      )
      perConversation.push({
        conversationId: conversation.id,
        messageId: message.id,
        role: message.role,
        snippet,
        highlights,
        score: message.role === 'user' ? score + 2 : score,
        updatedAt: conversation.updatedAt,
        lastMessagedAt: conversation.lastMessagedAt,
        title,
      })
    }
    perConversation.sort((a, b) => b.score - a.score)
    hits.push(...perConversation.slice(0, MAX_HITS_PER_CONVERSATION))
  }

  return hits
    .sort((a, b) => b.score - a.score || b.lastMessagedAt - a.lastMessagedAt)
    .slice(0, limit)
}

/** Lowercase text without accents, and runs of spaces made one. */
function foldForHistorySearch(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

/** The typed words, each compared by itself so their order does not matter. */
function historySearchWords(query: string): Set<string> {
  return new Set(foldForHistorySearch(query).split(' ').filter(Boolean))
}

/** True when a title contains every word typed into the search. */
export function matchesHistoryText(text: string, query: string): boolean {
  const folded = foldForHistorySearch(text)
  return [...historySearchWords(query)].every((word) => folded.includes(word))
}

/**
 * True when every word of the query is somewhere in the messages the user
 * wrote; the title is one of them. Replies and server-written notes are not
 * searched.
 */
export function matchesUserHistorySearch(
  conversation: SearchableConversation,
  query: string,
): boolean {
  const missing = historySearchWords(query)
  for (const message of conversation.messages) {
    if (missing.size === 0) break
    if (message.role !== 'user') continue
    const text = foldForHistorySearch(searchableMessageText(message))
    for (const word of missing) if (text.includes(word)) missing.delete(word)
  }
  return missing.size === 0
}

function scoreText(
  folded: string,
  termCount: number,
  phrase: string,
  termPatterns: RegExp[],
  wordStartPatterns: RegExp[],
): number {
  let matchedTerms = 0
  let occurrences = 0
  let wordStarts = 0
  for (let index = 0; index < termPatterns.length; index += 1) {
    const count = countMatches(folded, termPatterns[index])
    if (count === 0) continue
    matchedTerms += 1
    occurrences += Math.min(count, 5)
    wordStarts += Math.min(countMatches(folded, wordStartPatterns[index]), 5)
  }
  if (matchedTerms === 0) return 0
  const phraseBonus = termCount > 1 && folded.includes(phrase) ? 50 : 0
  return (
    Math.round((matchedTerms / termCount) * 100) +
    phraseBonus +
    Math.min(occurrences, 10) * 2 +
    wordStarts * 3
  )
}

function buildSnippet(
  text: string,
  folded: { folded: string; positions: number[] },
  phrase: string,
  termPatterns: RegExp[],
): { snippet: string; highlights: Array<[number, number]> } {
  const anchorFolded = findAnchor(folded.folded, phrase, termPatterns)
  const anchor = folded.positions[anchorFolded] ?? text.length
  let start = Math.max(0, anchor - SNIPPET_LEAD_CHARS)
  let end = Math.min(text.length, start + SNIPPET_CHARS)
  start = Math.max(0, Math.min(start, end - SNIPPET_CHARS))
  // Snap to word boundaries so a snippet does not open mid-word.
  if (start > 0) {
    const space = text.indexOf(' ', start)
    if (space >= 0 && space < anchor) start = space + 1
  }
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end)
    if (space > anchor) end = space
  }
  // A slice through a surrogate pair leaves a lone half in the snippet.
  if (start > 0 && start < text.length && isLowSurrogate(text, start)) {
    start -= 1
  }
  if (end > 0 && end < text.length && isHighSurrogate(text, end - 1)) {
    end += 1
  }
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  const snippet = `${prefix}${text.slice(start, end)}${suffix}`
  const shift = prefix.length - start
  const ranges: Array<[number, number]> = []
  for (const pattern of termPatterns) {
    pattern.lastIndex = 0
    for (const match of folded.folded.matchAll(pattern)) {
      if (match[0].length === 0) continue
      const from = folded.positions[match.index]
      const to = folded.positions[match.index + match[0].length]
      if (from === undefined || to === undefined) continue
      const clippedFrom = Math.max(from, start)
      const clippedTo = Math.min(to, end)
      if (clippedFrom < clippedTo) {
        ranges.push([clippedFrom + shift, clippedTo + shift])
      }
    }
  }
  ranges.sort((a, b) => a[0] - b[0])
  const highlights: Array<[number, number]> = []
  for (const range of ranges) {
    const last = highlights[highlights.length - 1]
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1])
    else highlights.push([range[0], range[1]])
  }
  return { snippet, highlights }
}

function isHighSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  return code >= 0xdc00 && code <= 0xdfff
}

function findAnchor(
  text: string,
  phrase: string,
  termPatterns: RegExp[],
): number {
  const phraseAt = phrase ? text.indexOf(phrase) : -1
  if (phraseAt >= 0) return phraseAt
  let best = text.length
  for (const pattern of termPatterns) {
    pattern.lastIndex = 0
    const match = pattern.exec(text)
    if (match && match.index < best) best = match.index
  }
  return best === text.length ? 0 : best
}

function conversationTitle(messages: readonly UIMessage[]): string | undefined {
  for (const message of messages) {
    if (message.role !== 'user') continue
    const text = searchableMessageText(message)
    if (text) return truncateText(text, MAX_TITLE_CHARS)
  }
  return undefined
}

function countMatches(text: string, pattern: RegExp): number {
  pattern.lastIndex = 0
  let count = 0
  while (pattern.exec(text)) count += 1
  return count
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
