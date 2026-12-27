/**
 * Shared clipboard-paste rules for every message composer.
 *
 * Word, Excel, Numbers and PowerPoint put a picture of the copied text on the
 * clipboard beside the text. So a picture file alone does not mean a picture
 * was selected: the clipboard HTML tells what was selected (an `<img>` or
 * Word's `<v:imagedata>`). Text-only stays text-only; a selected picture is
 * attached in its place, with the text still inserted by the browser at the
 * caret. Pictures from a web page are loaded through the local server's safe
 * picture route (never this computer, the home network, or `file:`).
 */

import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from './attachments'
import { getAgentServerUrl } from './browser/helpers'

const TINY_PICTURE_PX = 32
export const PICTURE_LOAD_TIMEOUT_MS = 10_000

const PICTURE_TYPES = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
} as const

type PictureKind = keyof typeof PICTURE_TYPES

const PICTURE_EXTENSIONS: Record<PictureKind, string> = {
  png: 'png',
  jpeg: 'jpg',
  gif: 'gif',
  webp: 'webp',
}

export interface ClipboardItemLike {
  kind?: string
  getAsFile?: () => File | null
}

export interface ClipboardLike {
  items?: ArrayLike<ClipboardItemLike> | null
  files?: ArrayLike<File> | null
  getData?: (type: string) => string
}

export type PictureLoader = (src: string, signal?: AbortSignal) => Promise<File>

export interface ClipboardPasteOptions {
  /** False when the composer cannot take attachments (busy, or switched off). */
  canAttach?: boolean
  /** Attachments already waiting in the composer, for the per-message cap. */
  existingAttachmentCount?: number
  attach: (files: File[]) => unknown
  loadPicture?: PictureLoader
  /** How long all pictures of one paste may take to load together. */
  loadTimeoutMs?: number
  /** The composer's existing error reporter (toast or attachment strip). */
  onError?: (message: string) => void
  /** Called once when pictures were selected but attaching is switched off. */
  onAttachDisabled?: () => void
}

export interface ClipboardPasteResult {
  /** True only when the browser must not insert the clipboard text. */
  preventDefault: boolean
  /** True while pictures are still being loaded or attached (see done). */
  pending: boolean
  /** True when pending pictures come from their addresses, which can take long. */
  loadingPictures: boolean
  /** Resolves once every selected picture has been loaded and attached. */
  done: Promise<void>
}

export interface PictureLoaderDeps {
  fetchImpl?: typeof fetch
  serverUrl?: () => Promise<string>
  timeoutMs?: number
}

export class PictureLoadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PictureLoadError'
  }
}

interface HtmlPicture {
  src: string
}

/** True for names and addresses of this computer, LAN or link-local hosts. */
export function isBlockedPictureHost(rawHost: string): boolean {
  let host = rawHost.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  host = host.replace(/\.+$/, '')
  if (!host || host.includes('%')) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local')
  ) {
    return true
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split('.').map(Number)
    return isBlockedIpv4(a, b)
  }
  if (host.includes(':')) return isBlockedIpv6(host)
  if (/^\d+$/.test(host)) return true
  return false
}

function isBlockedIpv4(a: number, b: number): boolean {
  return (
    Number.isNaN(a) ||
    Number.isNaN(b) ||
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

function expandIpv6(host: string): number[] | null {
  const halves = host.split('::')
  if (halves.length > 2) return null
  const parse = (part: string): number[] | null => {
    if (!part) return []
    const groups = part.split(':')
    const result: number[] = []
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i] as string
      if (group.includes('.')) {
        if (i !== groups.length - 1) return null
        const parts = group.split('.').map(Number)
        if (
          parts.length !== 4 ||
          parts.some(
            (value) => !Number.isInteger(value) || value < 0 || value > 255,
          )
        ) {
          return null
        }
        result.push(
          ((parts[0] as number) << 8) | (parts[1] as number),
          ((parts[2] as number) << 8) | (parts[3] as number),
        )
        continue
      }
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null
      result.push(Number.parseInt(group, 16))
    }
    return result
  }
  if (halves.length === 1) {
    const all = parse(halves[0] as string)
    return all && all.length === 8 ? all : null
  }
  const left = parse(halves[0] as string)
  const right = parse(halves[1] as string)
  if (!left || !right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

function isBlockedIpv6(host: string): boolean {
  const groups = expandIpv6(host)
  if (!groups) return true
  const [first] = groups as [number, ...number[]]
  const embeddedPrivateIpv4 = () =>
    isBlockedIpv4((groups[6] as number) >> 8, (groups[6] as number) & 0xff)
  if (
    groups.slice(0, 5).every((value) => value === 0) &&
    groups[5] === 0xffff
  ) {
    return embeddedPrivateIpv4()
  }
  if (
    groups.slice(0, 4).every((value) => value === 0) &&
    groups[4] === 0xffff &&
    groups[5] === 0
  ) {
    return embeddedPrivateIpv4()
  }
  if (groups.slice(0, 6).every((value) => value === 0)) return true
  if (first === 0x64 && groups[1] === 0xff9b) {
    if (groups[2] === 0x1) return true
    if (groups.slice(2, 6).every((value) => value === 0)) {
      return embeddedPrivateIpv4()
    }
  }
  if ((first & 0xfe00) === 0xfc00) return true
  if ((first & 0xffc0) === 0xfe80) return true
  if ((first & 0xff00) === 0xff00) return true
  if ((first & 0xffc0) === 0xfec0) return true
  return false
}

type PictureSource =
  | { kind: 'remote' | 'data'; url?: string }
  | { kind: 'blocked'; reason: string }
  | { kind: 'unsupported' }

function classifyPictureSource(raw: string): PictureSource {
  const src = raw.trim()
  if (!src) return { kind: 'unsupported' }
  if (/^data:/i.test(src)) return { kind: 'data' }
  let url: URL
  try {
    url = new URL(src)
  } catch {
    return { kind: 'unsupported' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { kind: 'unsupported' }
  }
  if (url.username || url.password) {
    return {
      kind: 'blocked',
      reason: 'Picture addresses with sign-in are not loaded.',
    }
  }
  if (isBlockedPictureHost(url.hostname)) {
    return {
      kind: 'blocked',
      reason: 'Pictures on this computer or your home network are not loaded.',
    }
  }
  return { kind: 'remote', url: url.toString() }
}

/** The accepted raster picture type from a file's first bytes. */
export function sniffPicture(bytes: Uint8Array): PictureKind | null {
  const starts = (prefix: number[]) =>
    bytes.length >= prefix.length &&
    prefix.every((byte, index) => bytes[index] === byte)
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png'
  if (starts([0xff, 0xd8, 0xff])) return 'jpeg'
  if (
    starts([0x47, 0x49, 0x46, 0x38]) &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'gif'
  }
  if (
    bytes.length >= 12 &&
    starts([0x52, 0x49, 0x46, 0x46]) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'webp'
  }
  return null
}

function jpegDimensions(
  bytes: Uint8Array,
  view: DataView,
): { width: number; height: number } | null {
  let offset = 2
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    let marker = bytes[offset + 1] as number
    while (marker === 0xff && offset + 2 < bytes.length) {
      offset += 1
      marker = bytes[offset + 1] as number
    }
    offset += 2
    if (
      marker === 0xd8 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      continue
    }
    if (marker === 0xd9 || marker === 0xda) break
    if (offset + 1 >= bytes.length) break
    const length = view.getUint16(offset)
    if (length < 2) break
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 6 < bytes.length) {
        return {
          height: view.getUint16(offset + 3),
          width: view.getUint16(offset + 5),
        }
      }
      break
    }
    offset += length
  }
  return null
}

function webpDimensions(
  bytes: Uint8Array,
  view: DataView,
): { width: number; height: number } | null {
  if (bytes.length < 25) return null
  const chunk = String.fromCharCode(...bytes.slice(12, 16))
  if (chunk === 'VP8X' && bytes.length >= 30) {
    const width =
      1 +
      (bytes[24] as number) +
      ((bytes[25] as number) << 8) +
      ((bytes[26] as number) << 16)
    const height =
      1 +
      (bytes[27] as number) +
      ((bytes[28] as number) << 8) +
      ((bytes[29] as number) << 16)
    return { width, height }
  }
  if (chunk === 'VP8 ' && bytes.length >= 30) {
    return {
      width: view.getUint16(26, true) & 0x3fff,
      height: view.getUint16(28, true) & 0x3fff,
    }
  }
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    const bits =
      (bytes[21] as number) |
      ((bytes[22] as number) << 8) |
      ((bytes[23] as number) << 16) |
      ((bytes[24] as number) << 24)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  return null
}

/** Intrinsic pixel size when it can be read from the picture header. */
export function pictureDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  const kind = sniffPicture(bytes)
  if (!kind) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (kind === 'png' && bytes.length >= 24) {
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (kind === 'gif' && bytes.length >= 10) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) }
  }
  if (kind === 'jpeg') return jpegDimensions(bytes, view)
  if (kind === 'webp') return webpDimensions(bytes, view)
  return null
}

function isTinySize(width: number, height: number): boolean {
  return width < TINY_PICTURE_PX || height < TINY_PICTURE_PX
}

function decodeEntities(value: string): string {
  return value.replace(
    /&(amp|lt|gt|quot|#39|apos|nbsp|#x[0-9a-f]+|#\d+);/gi,
    (whole, name: string) => {
      const key = name.toLowerCase()
      if (key === 'amp') return '&'
      if (key === 'lt') return '<'
      if (key === 'gt') return '>'
      if (key === 'quot') return '"'
      if (key === 'apos' || key === '#39') return "'"
      if (key === 'nbsp') return '\u00a0'
      if (key.startsWith('#x')) {
        const code = Number.parseInt(key.slice(2), 16)
        return safeCodePoint(code, whole)
      }
      if (key.startsWith('#')) {
        const code = Number.parseInt(key.slice(1), 10)
        return safeCodePoint(code, whole)
      }
      return whole
    },
  )
}

function safeCodePoint(code: number, fallback: string): string {
  try {
    return String.fromCodePoint(code)
  } catch {
    return fallback
  }
}

function parseAttributes(source: string): Map<string, string> {
  const attrs = new Map<string, string>()
  const pattern =
    /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g
  for (const match of source.matchAll(pattern)) {
    const name = (match[1] as string).toLowerCase()
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    attrs.set(name, decodeEntities(value))
  }
  return attrs
}

function styleValue(style: string, property: string): string | undefined {
  const pattern = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, 'i')
  const value = pattern.exec(style)?.[1]?.trim()
  return value || undefined
}

function lengthInPixels(
  value: string | undefined,
  fromStyle = false,
): number | undefined {
  if (!value) return undefined
  const match = fromStyle
    ? /^([0-9.]+)\s*px$/i.exec(value.trim())
    : /^([0-9.]+)\s*(?:px)?$/i.exec(value.trim())
  if (!match) return undefined
  const pixels = Number.parseFloat(match[1] as string)
  return Number.isFinite(pixels) ? pixels : undefined
}

function contentHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(
      /<\s*(script|style|head|title|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
      '',
    )
}

function parseHtmlPictures(html: string): HtmlPicture[] {
  if (!html) return []
  const pictures: HtmlPicture[] = []
  const content = contentHtml(html)
  const tagPattern = /<\s*(img|v:imagedata)\b([^>]*)>/gi
  for (const match of content.matchAll(tagPattern)) {
    const tag = (match[1] as string).toLowerCase()
    const rawAttrs = match[2] as string
    const attrs = parseAttributes(rawAttrs)
    // A description may contain the word "hidden" too.
    const withoutValues = rawAttrs.replace(/"[^"]*"|'[^']*'/g, '""')
    const src = (
      tag === 'v:imagedata'
        ? (attrs.get('src') ?? attrs.get('o:href') ?? attrs.get('href') ?? '')
        : (attrs.get('src') ?? '')
    ).trim()
    if (!src) continue
    const style = attrs.get('style') ?? ''
    const display = styleValue(style, 'display')?.toLowerCase()
    const visibility = styleValue(style, 'visibility')?.toLowerCase()
    const opacity = styleValue(style, 'opacity')
    if (
      /(?:^|\s)hidden(?:\s|=|$)/i.test(withoutValues) ||
      attrs.has('hidden') ||
      display === 'none' ||
      visibility === 'hidden' ||
      (opacity !== undefined && Number.parseFloat(opacity) === 0)
    ) {
      continue
    }
    const width =
      lengthInPixels(styleValue(style, 'width'), true) ??
      lengthInPixels(attrs.get('width'))
    const height =
      lengthInPixels(styleValue(style, 'height'), true) ??
      lengthInPixels(attrs.get('height'))
    if (
      (width !== undefined && width < TINY_PICTURE_PX) ||
      (height !== undefined && height < TINY_PICTURE_PX)
    ) {
      continue
    }
    pictures.push({ src })
  }
  return pictures
}

/** Visible text outside pictures: tells a single Word picture from text + picture. */
function htmlTextOutsidePictures(html: string): string {
  if (!html) return ''
  const withoutHidden = contentHtml(html).replace(
    /<\s*(img|v:imagedata)\b[^>]*>/gi,
    ' ',
  )
  const text = decodeEntities(withoutHidden.replace(/<[^>]*>/g, ' '))
  return text
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function readClipboardFiles(
  clipboard: ClipboardLike | null | undefined,
): File[] {
  if (!clipboard) return []
  const fromItems: File[] = []
  const items = clipboard.items
  if (items) {
    for (const item of Array.from(items)) {
      if (item?.kind !== 'file') continue
      const file = item.getAsFile?.()
      if (file) fromItems.push(file)
    }
  }
  if (fromItems.length > 0) return fromItems
  return Array.from(clipboard.files ?? []).filter(Boolean)
}

function isPictureFile(file: File): boolean {
  if (file.type.toLowerCase().startsWith('image/')) return true
  return /\.(png|jpe?g|gif|webp)$/i.test(file.name)
}

function pictureBaseName(url: URL): string {
  const last = url.pathname.split('/').filter(Boolean).pop() ?? ''
  try {
    return decodeURIComponent(last) || 'image'
  } catch {
    return last || 'image'
  }
}

function pictureStem(baseName: string): string {
  const dot = baseName.lastIndexOf('.')
  return (dot > 0 ? baseName.slice(0, dot) : baseName) || 'image'
}

function pictureName(stem: string, kind: PictureKind): string {
  return `${stem || 'image'}.${PICTURE_EXTENSIONS[kind]}`
}

function tooLarge(name: string): PictureLoadError {
  return new PictureLoadError(
    `"${name}" is too large (max ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB).`,
  )
}

function loadDataPicture(src: string): File {
  const match = /^data:([^,]*),([\s\S]*)$/i.exec(src)
  if (!match) {
    throw new PictureLoadError('That data address did not contain a picture.')
  }
  const header = (match[1] as string).toLowerCase().split(';')
  const mime = (header[0] as string).trim()
  const kind =
    mime === 'image/jpg' || mime === 'image/jpeg'
      ? 'jpeg'
      : mime === 'image/png'
        ? 'png'
        : mime === 'image/gif'
          ? 'gif'
          : mime === 'image/webp'
            ? 'webp'
            : null
  if (!kind || !header.slice(1).includes('base64')) {
    throw new PictureLoadError('That data address did not contain a picture.')
  }
  const base64 = (match[2] as string).replace(/\s+/g, '')
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const estimated = Math.floor((base64.length * 3) / 4) - padding
  if (estimated > MAX_ATTACHMENT_BYTES) {
    throw tooLarge('image')
  }
  let binary: string
  try {
    binary = atob(base64)
  } catch {
    throw new PictureLoadError('That data address did not contain a picture.')
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  const sniffed = sniffPicture(bytes)
  if (!sniffed) {
    throw new PictureLoadError('That data address did not contain a picture.')
  }
  return new File([bytes], pictureName('image', sniffed), {
    type: PICTURE_TYPES[sniffed],
  })
}

async function loadRemotePicture(
  raw: string,
  deps: PictureLoaderDeps,
  signal?: AbortSignal,
): Promise<File> {
  const classified = classifyPictureSource(raw)
  if (classified.kind === 'blocked') {
    throw new PictureLoadError(classified.reason)
  }
  if (classified.kind !== 'remote' || !classified.url) {
    throw new PictureLoadError('That picture address is not supported.')
  }
  const url = new URL(classified.url)
  const baseName = pictureBaseName(url)
  const stem = pictureStem(baseName)
  const serverUrlFn = deps.serverUrl ?? getAgentServerUrl
  let serverUrl: string
  try {
    serverUrl = await serverUrlFn()
  } catch {
    throw new PictureLoadError(`"${baseName}" could not be loaded.`)
  }
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const timeoutMs = deps.timeoutMs ?? PICTURE_LOAD_TIMEOUT_MS
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, timeoutMs)
  if (signal?.aborted) abort()
  signal?.addEventListener('abort', abort, { once: true })
  try {
    let response: Response
    try {
      response = await fetchImpl(
        `${serverUrl}/files/picture?url=${encodeURIComponent(url.toString())}`,
        {
          method: 'GET',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
          signal: controller.signal,
        },
      )
    } catch {
      if (controller.signal.aborted) {
        throw new PictureLoadError(`"${baseName}" took too long to load.`)
      }
      throw new PictureLoadError(`"${baseName}" could not be loaded.`)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new PictureLoadError(`"${baseName}" could not be loaded.`)
    }
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES) {
      await response.body?.cancel().catch(() => undefined)
      throw tooLarge(baseName)
    }
    let bytes: Uint8Array<ArrayBuffer>
    try {
      bytes = new Uint8Array(await response.arrayBuffer())
    } catch {
      if (controller.signal.aborted) {
        throw new PictureLoadError(`"${baseName}" took too long to load.`)
      }
      throw new PictureLoadError(`"${baseName}" could not be loaded.`)
    }
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw tooLarge(baseName)
    }
    const kind = sniffPicture(bytes)
    if (!kind) {
      throw new PictureLoadError(
        `"${baseName}" is not a picture that can be attached.`,
      )
    }
    return new File([bytes], pictureName(stem, kind), {
      type: PICTURE_TYPES[kind],
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export async function loadPictureAsFile(
  src: string,
  deps: PictureLoaderDeps = {},
  signal?: AbortSignal,
): Promise<File> {
  const trimmed = src.trim()
  if (/^data:/i.test(trimmed)) return loadDataPicture(trimmed)
  return loadRemotePicture(trimmed, deps, signal)
}

export function createPictureLoader(
  deps: PictureLoaderDeps = {},
): PictureLoader {
  return (src, signal) => loadPictureAsFile(src, deps, signal)
}

const defaultPictureLoader = createPictureLoader()

async function isTinyLoadedPicture(file: File): Promise<boolean> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer())
    const size = pictureDimensions(bytes)
    return size !== null && isTinySize(size.width, size.height)
  } catch {
    return false
  }
}

/**
 * Loads the pictures of one paste side by side under one time limit, so a slow
 * site holds the message back once and not once per picture.
 */
async function loadTogether(
  entries: Array<{ src: string }>,
  loader: PictureLoader,
  timeoutMs: number,
): Promise<PromiseSettledResult<File>[]> {
  const limit = new AbortController()
  const timer = setTimeout(() => limit.abort(), timeoutMs)
  try {
    return await Promise.allSettled(
      entries.map(({ src }) => {
        const late = new Promise<never>((_resolve, reject) => {
          limit.signal.addEventListener('abort', () =>
            reject(
              new PictureLoadError(
                `"${pictureBaseName(new URL(src.trim()))}" took too long to load.`,
              ),
            ),
          )
        })
        return Promise.race([loader(src, limit.signal), late])
      }),
    )
  } finally {
    clearTimeout(timer)
  }
}

function attachLoadedInOrder(
  entries: Array<{ src: string }>,
  deferredErrors: string[],
  context: {
    canAttach: boolean
    loader: PictureLoader
    options: ClipboardPasteOptions
    pending: Promise<unknown>[]
    notifyDisabled: () => void
  },
): void {
  const { canAttach, loader, options, pending, notifyDisabled } = context
  if (!canAttach) {
    notifyDisabled()
    pending.push(Promise.resolve())
    return
  }
  const slots = Math.max(
    0,
    MAX_ATTACHMENTS_PER_MESSAGE - (options.existingAttachmentCount ?? 0),
  )
  const chosen = entries.slice(0, slots)
  if (entries.length > slots) {
    options.onError?.(
      slots === 0
        ? `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message.`
        : `Only the first ${slots} of ${entries.length} files were attached (max ${MAX_ATTACHMENTS_PER_MESSAGE}).`,
    )
  }
  if (chosen.length === 0) {
    for (const error of deferredErrors) options.onError?.(error)
    pending.push(Promise.resolve())
    return
  }
  pending.push(
    (async () => {
      const errors = [...deferredErrors]
      const loaded = await loadTogether(
        chosen,
        loader,
        options.loadTimeoutMs ?? PICTURE_LOAD_TIMEOUT_MS,
      )
      // Attached in page order, whichever arrived first.
      for (const picture of loaded) {
        if (picture.status === 'rejected') {
          errors.push(
            picture.reason instanceof Error
              ? picture.reason.message
              : 'The picture could not be loaded.',
          )
          continue
        }
        if (await isTinyLoadedPicture(picture.value)) continue
        try {
          await options.attach([picture.value])
        } catch {}
      }
      // Reported last, so a successful attach cannot clear them.
      for (const error of errors) options.onError?.(error)
    })(),
  )
}

export function handleClipboardPaste(
  clipboard: ClipboardLike | null | undefined,
  options: ClipboardPasteOptions,
): ClipboardPasteResult {
  const canAttach = options.canAttach ?? true
  const text = clipboard?.getData?.('text/plain') ?? ''
  const html = clipboard?.getData?.('text/html') ?? ''
  const files = readClipboardFiles(clipboard)
  const htmlPictures = parseHtmlPictures(html)
  const htmlText = htmlTextOutsidePictures(html)
  const hasText = text.length > 0 || htmlText.length > 0
  const loader = options.loadPicture ?? defaultPictureLoader
  let disabledNotified = false

  const notifyDisabled = () => {
    if (disabledNotified) return
    disabledNotified = true
    options.onAttachDisabled?.()
  }

  const pending: Promise<unknown>[] = []
  let loadingPictures = false

  const attachAll = (list: File[]) => {
    if (list.length === 0) return
    if (!canAttach) {
      notifyDisabled()
      return
    }
    const result = options.attach(list)
    if (
      result &&
      typeof result === 'object' &&
      'then' in result &&
      typeof result.then === 'function'
    ) {
      pending.push(
        Promise.resolve(result as Promise<unknown>).catch(() => undefined),
      )
    }
  }

  const loadPictures = (
    entries: Array<{ src: string }>,
    deferredErrors: string[] = [],
  ) => {
    loadingPictures = canAttach
    attachLoadedInOrder(entries, deferredErrors, {
      canAttach,
      loader,
      options,
      pending,
      notifyDisabled,
    })
  }

  const result = (preventDefault: boolean): ClipboardPasteResult => ({
    preventDefault,
    pending: pending.length > 0,
    loadingPictures,
    done: Promise.all(pending).then(() => {}),
  })

  if (!hasText) {
    if (files.length > 0) {
      const prevent = canAttach || Boolean(options.onAttachDisabled)
      attachAll(files)
      return result(prevent)
    }
    const classified = htmlPictures.map((picture) => ({
      picture,
      source: classifyPictureSource(picture.src),
    }))
    const loadable: typeof classified = []
    const blockedErrors: string[] = []
    for (const entry of classified) {
      if (entry.source.kind === 'blocked')
        blockedErrors.push(entry.source.reason)
      else if (entry.source.kind === 'remote' || entry.source.kind === 'data') {
        loadable.push(entry)
      }
    }
    if (loadable.length > 0) {
      const prevent = canAttach || Boolean(options.onAttachDisabled)
      loadPictures(
        loadable.map((entry) => ({ src: entry.picture.src })),
        blockedErrors,
      )
      return result(prevent)
    }
    for (const error of blockedErrors) options.onError?.(error)
    return result(false)
  }

  if (htmlPictures.length === 0) {
    return result(false)
  }

  const classified = htmlPictures.map((picture) => ({
    picture,
    source: classifyPictureSource(picture.src),
  }))
  const pictureFiles = files.filter(isPictureFile)
  const onlyPicturesInHtml = htmlText.length === 0

  // Word points selected pictures at file:///..., which cannot be read. The
  // one clipboard image is the picture only when the selection held nothing
  // else; otherwise it is a rendering of everything and only the text goes in.
  if (
    classified.length === 1 &&
    classified[0]?.source.kind === 'unsupported' &&
    pictureFiles.length === 1 &&
    onlyPicturesInHtml
  ) {
    attachAll(pictureFiles)
    return result(false)
  }

  if (!canAttach) {
    const hasLoadable = classified.some(
      (entry) =>
        entry.source.kind === 'remote' ||
        entry.source.kind === 'data' ||
        entry.source.kind === 'blocked',
    )
    if (hasLoadable) notifyDisabled()
    return result(false)
  }

  const loadable: Array<{ src: string }> = []
  const blockedErrors: string[] = []
  for (const entry of classified) {
    if (entry.source.kind === 'blocked') {
      blockedErrors.push(entry.source.reason)
      continue
    }
    if (entry.source.kind === 'remote' || entry.source.kind === 'data') {
      loadable.push({ src: entry.picture.src })
    }
  }
  if (loadable.length > 0) loadPictures(loadable, blockedErrors)
  else for (const error of blockedErrors) options.onError?.(error)
  return result(false)
}
