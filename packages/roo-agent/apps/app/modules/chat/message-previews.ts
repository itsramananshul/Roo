import type { FileUIPart, UIMessage } from 'ai'
import { partsOf } from './message-parts'

/**
 * Finds what in a message deserves an inline preview: attached file parts,
 * data URLs, and absolute local paths the agent mentions (it often writes a
 * chart, CSV or report to disk and names the path).
 *
 * Local files are read through the agent server's `GET /files/raw?path=`
 * endpoint (`&download=1` forces a download), because an extension page
 * cannot load `file://` URLs. Detection is deliberately conservative: only
 * absolute paths with a known extension, so prose like "a/b" never turns
 * into a broken card.
 */

export type PreviewKind = 'image' | 'pdf' | 'csv' | 'office' | 'file'

export type PreviewSource =
  | { type: 'path'; path: string }
  | { type: 'url'; url: string }

export interface PreviewTarget {
  key: string
  kind: PreviewKind
  name: string
  source: PreviewSource
  /** For CSV/TSV previews, the column separator. */
  delimiter?: ',' | '\t'
}

const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp']
const OFFICE_EXTENSIONS = [
  'xlsx',
  'xls',
  'docx',
  'doc',
  'pptx',
  'ppt',
  'odt',
  'ods',
  'odp',
]
const PREVIEW_EXTENSIONS = [
  ...IMAGE_EXTENSIONS,
  'pdf',
  'csv',
  'tsv',
  ...OFFICE_EXTENSIONS,
]
const EXTENSION_GROUP = PREVIEW_EXTENSIONS.join('|')

/** At most this many previews per message, so a file listing cannot flood it. */
export const MAX_PREVIEWS_PER_MESSAGE = 8
/** Data URLs above this size are not rendered inline. */
const MAX_DATA_URL_CHARS = 16 * 1024 * 1024

// A path in backticks may contain spaces; an unquoted one may not.
const BACKTICK_PATH = new RegExp(
  `\`((?:/|file://|[a-z]:[\\\\/])[^\`\\n]*?\\.(?:${EXTENSION_GROUP}))\``,
  'gi',
)
const BARE_PATH = new RegExp(
  `(?:^|[\\s(\\[<"'*])((?:(?:file://)?/|[a-z]:[\\\\/])[^\\s\`"'()<>\\[\\]]*?\\.(?:${EXTENSION_GROUP}))(?=$|[\\s)\\]>"'\`,;:!?*]|\\.(?:\\s|$))`,
  'gim',
)
// A target in angle brackets may contain spaces and parentheses.
const MARKDOWN_IMAGE_TARGET = /!\[[^\]]*\]\(\s*(?:<([^<>\n]+)>|([^)\s>]+))/g
const DATA_URL =
  /data:(image\/(?:png|jpeg|jpg|gif|webp|svg\+xml)|application\/pdf);base64,[A-Za-z0-9+/=]+/g

function extensionOf(name: string): string {
  const clean = name.split(/[?#]/)[0] ?? name
  const dot = clean.lastIndexOf('.')
  return dot >= 0 ? clean.slice(dot + 1).toLowerCase() : ''
}

/** `C:\out\chart.png` or `C:/out/chart.png`. */
const WINDOWS_PATH = /^[a-z]:[\\/]/i

function segments(path: string): string[] {
  return path.split(WINDOWS_PATH.test(path) ? /[\\/]/ : '/')
}

function basename(path: string): string {
  const parts = segments(path)
  return parts[parts.length - 1] || path
}

export function kindForName(name: string, mediaType?: string): PreviewKind {
  const ext = extensionOf(name)
  if (mediaType?.startsWith('image/') || IMAGE_EXTENSIONS.includes(ext)) {
    return 'image'
  }
  if (mediaType === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (
    mediaType === 'text/csv' ||
    mediaType === 'text/tab-separated-values' ||
    ext === 'csv' ||
    ext === 'tsv'
  ) {
    return 'csv'
  }
  if (OFFICE_EXTENSIONS.includes(ext)) return 'office'
  return 'file'
}

/**
 * A Markdown target as the path it stands for: `my%20chart.png` has a space.
 * An encoded slash is part of a name, not a folder, so it stays encoded.
 */
function decodeTarget(target: string): string {
  try {
    return decodeURIComponent(target.replace(/%(?=2f|5c)/gi, '%25'))
  } catch {
    // A plain `100%.png`.
    return target
  }
}

/** Normalizes `file:///a%20b.png`, `/a b.png` and `C:\a b.png` to a plain absolute path. */
export function toLocalPath(raw: string): string | null {
  let path = raw.trim()
  if (path.toLowerCase().startsWith('file://')) {
    path = path.slice('file://'.length)
    try {
      // Folders in a URL are separated by forward slashes only.
      path = decodeURIComponent(path).replaceAll('\\', '/')
    } catch {
      return null
    }
    // file:///C:/out/chart.png
    if (WINDOWS_PATH.test(path.slice(1))) path = path.slice(1)
  }
  if (
    !WINDOWS_PATH.test(path) &&
    // Two slashes of either kind name another computer on Windows.
    (!path.startsWith('/') || /^[\\/]{2}/.test(path))
  )
    return null
  // Reject traversal so a preview only ever names the path it shows.
  if (segments(path).includes('..')) return null
  return path
}

/**
 * Preview targets mentioned in assistant text. Paths already rendered as a
 * Markdown image are skipped, so a chart is not displayed twice. The Markdown
 * renderer shows only `/path` images; it blocks file:// and data: ones, which
 * therefore keep their preview.
 */
export function findTextPreviewTargets(text: string): PreviewTarget[] {
  const renderedImages = new Set<string>()
  for (const match of text.matchAll(MARKDOWN_IMAGE_TARGET)) {
    const target = match[1] ?? match[2]
    if (!target?.startsWith('/')) continue
    // Both spellings: the text below still has the one written in the reply.
    renderedImages.add(target)
    const local = toLocalPath(decodeTarget(target))
    if (local) renderedImages.add(local)
  }

  const targets: PreviewTarget[] = []
  const seen = new Set<string>()
  const add = (target: PreviewTarget) => {
    if (seen.has(target.key) || targets.length >= MAX_PREVIEWS_PER_MESSAGE) {
      return
    }
    seen.add(target.key)
    targets.push(target)
  }

  const candidates: string[] = []
  for (const match of text.matchAll(BACKTICK_PATH)) {
    if (match[1]) candidates.push(match[1])
  }
  for (const match of text.matchAll(BARE_PATH)) {
    if (match[1]) candidates.push(match[1])
  }
  for (const candidate of candidates) {
    const path = toLocalPath(candidate)
    if (!path) continue
    const kind = kindForName(path)
    if (kind === 'image' && renderedImages.has(path)) continue
    const ext = extensionOf(path)
    add({
      key: `path:${path}`,
      kind,
      name: basename(path),
      source: { type: 'path', path },
      delimiter: ext === 'tsv' ? '\t' : kind === 'csv' ? ',' : undefined,
    })
  }

  for (const match of text.matchAll(DATA_URL)) {
    const url = match[0]
    if (url.length > MAX_DATA_URL_CHARS) continue
    const mediaType = match[1] ?? ''
    add({
      key: `data:${url.length}:${url.slice(-32)}`,
      kind: kindForName('', mediaType),
      name: mediaType === 'application/pdf' ? 'document.pdf' : 'image',
      source: { type: 'url', url },
    })
  }
  return targets
}

/** Preview targets for a message's attached file parts. */
export function findFilePartTargets(message: UIMessage): PreviewTarget[] {
  return partsOf(message)
    .filter((part): part is FileUIPart => part.type === 'file')
    .slice(0, MAX_PREVIEWS_PER_MESSAGE)
    .map((part, index) => {
      const name = part.filename || `attachment-${index + 1}`
      const local = part.url.startsWith('file://')
        ? toLocalPath(part.url)
        : null
      return {
        key: `file:${index}:${name}`,
        kind: kindForName(name, part.mediaType),
        name,
        source: local
          ? { type: 'path' as const, path: local }
          : { type: 'url' as const, url: part.url },
        delimiter: extensionOf(name) === 'tsv' ? ('\t' as const) : undefined,
      }
    })
}

/** URL of a local file on the agent server, optionally as a download. */
export function rawFileUrl(
  baseUrl: string,
  path: string,
  options?: { download?: boolean },
): string {
  const params = new URLSearchParams({ path })
  if (options?.download) params.set('download', '1')
  return `${baseUrl}/files/raw?${params.toString()}`
}

/** A source URL for rendering, or undefined while the base URL is unknown. */
export function previewUrl(
  source: PreviewSource,
  baseUrl: string | undefined,
  options?: { download?: boolean },
): string | undefined {
  if (source.type === 'url') return source.url
  return baseUrl ? rawFileUrl(baseUrl, source.path, options) : undefined
}

export const PREVIEW_UNAVAILABLE = 'Preview unavailable'
export const MISSING_FILE = 'This file is no longer there.'

export type LocalFileCheck =
  | { available: true }
  | { available: false; missing: boolean }

/** The words a card shows when a local file cannot be previewed. */
export function localFileNote(missing: boolean): string {
  return missing ? MISSING_FILE : PREVIEW_UNAVAILABLE
}

/**
 * Asks the agent server whether a local file can be opened. The server only
 * serves its output folder and answers other paths with a JSON error; a 404
 * means the file itself is gone, in new and released servers alike.
 */
export async function checkLocalFile(url: string): Promise<LocalFileCheck> {
  let response: Response
  try {
    response = await fetch(url)
  } catch {
    return { available: false, missing: false }
  }
  if (response.ok) {
    await response.body?.cancel().catch(() => undefined)
    return { available: true }
  }
  await response.body?.cancel().catch(() => undefined)
  return { available: false, missing: response.status === 404 }
}

// Absolute paths on this computer start in a system folder or name a file
// with an extension; other `/...` links are web-root addresses.
const LOCAL_ROOT =
  /^\/(?:Users|home|root|tmp|var|private|opt|etc|mnt|Volumes|Applications|Library|System|workspace|workspaces|usr|srv|run|bin|sbin|dev|proc|sys|data)\//i
const HAS_EXTENSION = /\.[^/\s]+$/

/**
 * The absolute local path a Markdown or HTML link points at, or null for a
 * web address or relative link. Accepts `/Users/...`, `file:///...` and
 * `C:\...`.
 */
export function localPathFromHref(href: string): string | null {
  if (href.toLowerCase().startsWith('file://')) return toLocalPath(href)
  // Markdown turns the backslashes of `C:\out\run.log` into `%5C`.
  if (/^[a-z]:(?:[\\/]|%5c)/i.test(href)) {
    return toLocalPath(decodeTarget(href.replace(/%5c/gi, '\\')))
  }
  if (href.startsWith('/') && !/^[\\/]{2}/.test(href)) {
    const path = decodeTarget(href)
    if (LOCAL_ROOT.test(path) || HAS_EXTENSION.test(path)) {
      return toLocalPath(path)
    }
  }
  return null
}

/**
 * Rewrites a Markdown image/link target that points at a local file so the
 * extension page can load it. Anything else is returned unchanged.
 */
export function resolveLocalHref(
  href: string | undefined,
  baseUrl: string | undefined,
): string | undefined {
  if (!href || !baseUrl) return href
  if (!href.startsWith('/') && !href.toLowerCase().startsWith('file://')) {
    return href
  }
  // The Markdown renderer percent-encodes spaces and accents. toLocalPath
  // decodes a file:// URL itself.
  const path = toLocalPath(href.startsWith('/') ? decodeTarget(href) : href)
  if (!path || !PREVIEW_EXTENSIONS.includes(extensionOf(path))) return href
  return rawFileUrl(baseUrl, path)
}

/**
 * A small RFC 4180 CSV parser: quoted fields, doubled quotes, embedded
 * separators and newlines. Stops after `maxRows` rows so a huge file only
 * costs what is shown.
 */
export function parseDelimited(
  text: string,
  delimiter: ',' | '\t' = ',',
  maxRows = 100,
): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        field += char
      }
      continue
    }
    if (char === '"' && field === '') {
      quoted = true
    } else if (char === delimiter) {
      row.push(field)
      field = ''
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1
      row.push(field)
      field = ''
      rows.push(row)
      row = []
      if (rows.length >= maxRows) return rows
    } else {
      field += char
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/** Decodes a base64 or percent-encoded data URL; null when it is malformed. */
export function decodeDataUrl(
  url: string,
): { mediaType: string; bytes: Uint8Array } | null {
  const match = /^data:([^,]*?),/i.exec(url)
  if (!match) return null
  const meta = match[1] ?? ''
  const isBase64 = /;base64$/i.test(meta)
  const mediaType = (meta.split(';')[0] || 'text/plain').toLowerCase()
  const body = url.slice(match[0].length)
  try {
    if (isBase64) {
      const binary = atob(body.replace(/\s+/g, ''))
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index)
      }
      return { mediaType, bytes }
    }
    return {
      mediaType,
      bytes: new TextEncoder().encode(decodeURIComponent(body)),
    }
  } catch {
    return null
  }
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] // "%PDF-"

/** True when the bytes start with the PDF header, whatever the name says. */
export function isPdfBytes(bytes: Uint8Array): boolean {
  return PDF_MAGIC.every((byte, index) => bytes[index] === byte)
}

/** Raster images a browser renders without running anything. */
const INERT_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
])

/**
 * A PDF data URL as a blob the built-in viewer can frame, or null when the
 * bytes are not a PDF. The blob is always typed application/pdf, so a file
 * named *.pdf that holds HTML is never rendered as a page at the extension's
 * origin.
 */
export function pdfBlobFromDataUrl(url: string): Blob | null {
  const decoded = decodeDataUrl(url)
  if (!decoded || !isPdfBytes(decoded.bytes)) return null
  return new Blob([decoded.bytes as BlobPart], { type: 'application/pdf' })
}

/**
 * A data URL as a blob safe to open in a new tab (Chrome refuses to open
 * data: URLs there). Only real PDFs and raster images keep a renderable type;
 * text-like content opens as plain text, and anything else (HTML, SVG, XML)
 * downloads instead of running at the extension's origin.
 */
export function openableBlobFromDataUrl(url: string): Blob | null {
  const decoded = decodeDataUrl(url)
  if (!decoded) return null
  const { mediaType, bytes } = decoded
  const type = isPdfBytes(bytes)
    ? 'application/pdf'
    : INERT_IMAGE_TYPES.has(mediaType)
      ? mediaType
      : mediaType === 'text/plain' ||
          mediaType === 'text/csv' ||
          mediaType === 'text/tab-separated-values' ||
          mediaType === 'text/markdown' ||
          mediaType === 'application/json'
        ? 'text/plain;charset=utf-8'
        : 'application/octet-stream'
  return new Blob([bytes as BlobPart], { type })
}
