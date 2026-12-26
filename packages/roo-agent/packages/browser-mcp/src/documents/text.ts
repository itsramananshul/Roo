/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Plain-text helpers shared by the document extractors.
 */

import { isUtf8 } from 'node:buffer'
import { decodeWesternText } from './western-text'

/**
 * Decodes bytes as text, honoring UTF-8 and UTF-16 byte-order marks. Bytes
 * that are not UTF-8 are read as Windows-1252, which is what Excel's plain CSV
 * and older Windows files use, if the text clearly fits it. Otherwise every
 * byte that is not UTF-8 stays visible as a gap.
 */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  }
  if (!isUtf8(bytes)) {
    const western = decodeWesternText(bytes)
    if (western !== null) return western
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_match, code) => safeCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) =>
      safeCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&amp;/g, '&')
}

function safeCodePoint(code: number): string {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
    ? String.fromCodePoint(code)
    : ''
}

/** Collapses runs of blank lines and trailing spaces; keeps line structure. */
export function normalizeWhitespace(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t ]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Readable text from HTML: scripts and styles dropped, block ends become newlines. */
export function htmlToText(html: string): string {
  const withoutCode = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
  const withBreaks = withoutCode
    .replace(/<(?:br|hr)\b[^>]*>/gi, '\n')
    .replace(
      /<\/(?:p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre|table)>/gi,
      '\n',
    )
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, ' ')
  return normalizeWhitespace(
    decodeXmlEntities(withBreaks)
      .split('\n')
      .map((line) => line.replace(/[  ]{2,}/g, ' ').trim())
      .join('\n'),
  )
}
