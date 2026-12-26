/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Readable text from HTML.
 */

import { layOutTables, normalizeTables } from './tables'
import { decodeXmlEntities } from './text'

/** The text of a part without tables: block ends become line breaks. */
const partToText = (html: string) =>
  html
    .replace(/<(?:br|hr)\b[^>]*>/gi, '\n')
    .replace(
      /<\/(?:p|div|li|h[1-6]|section|article|header|footer|blockquote|pre)>/gi,
      '\n',
    )
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, ' ')

/** In a table the line breaks of the source only wrap a long line. */
const unwrap = (html: string) =>
  html
    .replace(/\s+/g, (space) => (space.includes('\n') ? '\n' : ' '))
    .replace(/>\n(?=<)/g, '><br>')
    .replaceAll('\n', ' ')

/** Readable text from HTML: scripts and styles dropped, tables row by row. */
export function htmlToText(html: string): string {
  const withoutCode = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
  const text = layOutTables(withoutCode, (part, inTable) =>
    partToText(inTable ? unwrap(part) : part),
  )
  return normalizeTables(
    decodeXmlEntities(text)
      .split('\n')
      .map((line) =>
        line.replace(/[ \u00a0]{2,}/g, ' ').replace(/^ +| +$/g, ''),
      )
      .join('\n'),
  )
}
