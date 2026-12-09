/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Format detection for the document reader.
 *
 * Callers hand us a name, a claimed media type and the bytes. Browsers and
 * operating systems are unreliable about media types (an .md file is often
 * `application/octet-stream`, a .csv can be `application/vnd.ms-excel`), so
 * the claim is only one signal: magic bytes win, then the extension, then the
 * claim.
 */

import { extname } from 'node:path'

export type DocumentFormat =
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'csv'
  | 'markdown'
  | 'json'
  | 'html'
  | 'text'
  | 'image'
  | 'unknown'

export const DOCX_MEDIA_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const XLSX_MEDIA_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const PPTX_MEDIA_TYPE =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation'

const EXTENSION_MEDIA_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': DOCX_MEDIA_TYPE,
  '.xlsx': XLSX_MEDIA_TYPE,
  '.pptx': PPTX_MEDIA_TYPE,
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
}

/** Best-effort media type from a file name; `application/octet-stream` when unknown. */
export function mediaTypeForName(name: string): string {
  return (
    EXTENSION_MEDIA_TYPES[extname(name).toLowerCase()] ??
    'application/octet-stream'
  )
}

/** Lower-cases and strips parameters (`text/plain; charset=utf-8` -> `text/plain`). */
export function normalizeMediaType(mediaType: string | undefined): string {
  return (
    mediaType?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream'
  )
}

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  if (bytes.byteLength < signature.length) return false
  return signature.every((value, index) => bytes[index] === value)
}

function isZip(bytes: Uint8Array): boolean {
  return startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])
}

/** Image formats recognized from their first bytes. SVG is text and is read as such. */
export function sniffImageMediaType(bytes: Uint8Array): string | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return 'image/png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return 'image/gif'
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (startsWith(bytes, [0x42, 0x4d])) return 'image/bmp'
  if (
    startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) ||
    startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])
  ) {
    return 'image/tiff'
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12))
    if (/^(heic|heix|hevc|mif1|msf1)$/.test(brand)) return 'image/heic'
  }
  return undefined
}

const TEXT_MEDIA_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/xhtml+xml',
  'application/javascript',
  'application/x-yaml',
  'application/yaml',
])

/**
 * Decides how to read a file. Signals are ordered by trust: magic bytes,
 * then the extension, then the claimed media type. Office files are zips, so
 * a zip is only treated as Office when the name or claim says which one.
 */
export function detectDocumentFormat(input: {
  name: string
  mediaType?: string
  bytes: Uint8Array
}): DocumentFormat {
  const { bytes } = input
  const ext = extname(input.name).toLowerCase()
  const claimed = normalizeMediaType(input.mediaType)

  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) return 'pdf'
  if (sniffImageMediaType(bytes)) return 'image'
  if (isZip(bytes)) {
    if (ext === '.docx' || claimed === DOCX_MEDIA_TYPE) return 'docx'
    if (ext === '.xlsx' || claimed === XLSX_MEDIA_TYPE) return 'xlsx'
    if (ext === '.pptx' || claimed === PPTX_MEDIA_TYPE) return 'pptx'
    return 'unknown'
  }

  if (ext === '.csv' || ext === '.tsv' || claimed === 'text/csv') return 'csv'
  if (ext === '.md' || ext === '.markdown' || claimed === 'text/markdown') {
    return 'markdown'
  }
  if (ext === '.json' || claimed === 'application/json') return 'json'
  if (
    ext === '.html' ||
    ext === '.htm' ||
    claimed === 'text/html' ||
    claimed === 'application/xhtml+xml'
  ) {
    return 'html'
  }
  if (
    claimed.startsWith('text/') ||
    TEXT_MEDIA_TYPES.has(claimed) ||
    claimed === 'image/svg+xml' ||
    /^\.(txt|log|xml|ya?ml|svg|ini|toml|rtf)$/.test(ext)
  ) {
    return 'text'
  }
  // An unlabeled file that decodes as clean UTF-8 is still readable text.
  if (looksLikeText(bytes)) return 'text'
  return 'unknown'
}

/** True when the first few KB contain no NUL bytes and decode as UTF-8. */
function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false
  const sample = bytes.subarray(0, 8192)
  if (sample.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample)
    return true
  } catch {
    // A multi-byte character cut at the sample edge is fine; anything else is binary.
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(
        sample.subarray(0, Math.max(0, sample.byteLength - 4)),
      )
      return true
    } catch {
      return false
    }
  }
}
