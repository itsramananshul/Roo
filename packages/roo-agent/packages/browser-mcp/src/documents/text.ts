/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Plain-text helpers shared by the document extractors.
 */

import { isUtf8 } from 'node:buffer'

/**
 * A whole UTF-8 character of two bytes or more, in bytes read as Latin-1.
 * È, É or Ê before a no-break space, as in "CAFÉ !", does not count: read as
 * UTF-8 it is a letter that no text would have as its only accent.
 */
const UTF8_CHARACTER =
  /(?![\xc8-\xca]\xa0)[\xc2-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2}|[\xf0-\xf4][\x80-\xbf]{3}/

/**
 * Accents in Mac OS Roman, in bytes read as Latin-1: bytes that Windows-1252
 * leaves empty, or has as a capital or sign that cannot stand there ("cafŽ").
 */
const MAC_ACCENT =
  /[\x81\x8d\x8f\x90\x9d]|[a-z][\x8a\x8c\x8e\x9f]|[A-Za-z][\x83\x88\x89]|[a-z][\x87\x98][a-z]/

/**
 * Decodes bytes as text, honoring UTF-8 and UTF-16 byte-order marks. Bytes
 * that are not UTF-8 and hold no UTF-8 accent either are read as
 * Windows-1252, which is what Excel's plain CSV and older Windows files use.
 * Old Mac files are not: a visible gap is better than a wrong letter.
 */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  }
  // A UTF-8 mark is such a character too, so it settles the question.
  if (!isUtf8(bytes)) {
    const raw = latin1(bytes)
    if (!UTF8_CHARACTER.test(raw) && !looksLikeOldMacText(raw)) {
      return new TextDecoder('windows-1252').decode(bytes)
    }
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function looksLikeOldMacText(raw: string): boolean {
  // Only old Mac files end their lines with a carriage return alone.
  return (raw.includes('\r') && !raw.includes('\n')) || MAC_ACCENT.test(raw)
}

function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString(
    'latin1',
  )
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
