/**
 * Composer attachment helpers: validation, image compression, and the shape a
 * staged file takes on its way to the server.
 *
 * Every chat composer (side panel, new-tab agent command) stages files here
 * and sends them as AI SDK file parts (`toFilePart`). The chat session maps
 * those parts to the `/chat` request's `attachments`, and the server reads
 * them (apps/server/src/agent/attachments.ts):
 *
 *   images (PNG/JPEG/WebP/GIF)  downscaled here when large, sent as images;
 *                               a text-only model gets OCR text instead
 *   documents                   sent as their original bytes; the server
 *                               extracts text (PDF incl. scanned, DOCX, XLSX,
 *                               PPTX, CSV, Markdown, text, JSON, HTML) and
 *                               OCRs other image formats (HEIC, TIFF, BMP)
 *
 * Limits mirror the server: 25 MB per file, 10 files per message, and a
 * total that keeps the JSON body under the local server's 128 MB cap.
 */

import type { FileUIPart } from 'ai'

export const MAX_ATTACHMENTS_PER_MESSAGE = 10
/** The server's limit on an attachment's display name (`/chat` schema). */
const MAX_ATTACHMENT_NAME_CHARS = 255
/** Per file, before base64. The server refuses anything larger. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
/** All files in one message, before base64 (x4/3 on the wire, under 128 MB). */
const MAX_TOTAL_ATTACHMENT_BYTES = 64 * 1024 * 1024
/** Images at or below this size and edge are sent untouched. */
const IMAGE_PASSTHROUGH_BYTES = 1.5 * 1024 * 1024
const IMAGE_LONG_EDGE_CAP = 2048
/** A long image that would end up narrower and smaller than this is split. */
const IMAGE_MIN_READABLE_EDGE = 512
const IMAGE_MIN_READABLE_SCALE = 0.6
/** Some models refuse longer images once a chat holds many of them. */
const IMAGE_TILE_EDGE = 2000
/** Pixels a piece repeats of the one before, so that no line of text is cut. */
const IMAGE_TILE_OVERLAP = 80

/** Image types vision models accept directly; these may be recompressed. */
const VISION_IMAGE_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
] as const

/** Media types the server can read, by extension when the browser gives none. */
const DOCUMENT_EXTENSIONS: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  bmp: 'image/bmp',
}

const DOCUMENT_MEDIA_TYPES = new Set(Object.values(DOCUMENT_EXTENSIONS))
const LEGACY_OFFICE = new Set(['doc', 'xls', 'ppt'])

export type ServerImageAttachment = {
  kind: 'image'
  mediaType: string
  dataUrl: string
  name?: string
}

/** A document travels as its original bytes; the server extracts the text. */
export type ServerFileAttachment = {
  kind: 'file'
  mediaType: string
  name: string
  dataUrl: string
}

export type ServerAttachmentPayload =
  | ServerImageAttachment
  | ServerFileAttachment

/** UI-side representation: what the composer needs to render a chip. */
export interface StagedAttachment {
  id: string
  kind: 'image' | 'file'
  mediaType: string
  name: string
  /** Bytes as sent (after any image compression). */
  size: number
  // Set for images so the chip thumbnail can render directly.
  dataUrl?: string
  // Pre-computed payload for the server. Built once at staging time so
  // re-renders don't re-encode large blobs.
  payload: ServerAttachmentPayload
}

export type AttachmentValidationError =
  | { code: 'too_many'; message: string }
  | { code: 'unsupported_type'; message: string; mediaType: string }
  | { code: 'too_large'; message: string }
  | { code: 'read_failed'; message: string }
  /** Attached, but with something the user should know about. */
  | { code: 'hard_to_read'; message: string }
  | { code: 'no_places_left'; message: string }

export type StageAttachmentResult =
  | { ok: true; attachments: StagedAttachment[]; tooSmallToRead?: boolean }
  | { ok: false; error: AttachmentValidationError }

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

/**
 * Keeps a file name within the server's limit. The extension survives so the
 * server still recognises the document type.
 */
export function clampAttachmentName(name: string): string {
  if (name.length <= MAX_ATTACHMENT_NAME_CHARS) return name
  const ext = extensionOf(name)
  const suffix = ext && ext.length < 16 ? `.${ext}` : ''
  const head = Array.from(name.slice(0, name.length - suffix.length))
  let kept = ''
  // Whole code points only, so an emoji is never cut in half.
  for (const char of head) {
    if (
      kept.length + char.length + 1 + suffix.length >
      MAX_ATTACHMENT_NAME_CHARS
    )
      break
    kept += char
  }
  return `${kept}…${suffix}`
}

function isVisionImage(mediaType: string): boolean {
  return (VISION_IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType)
}

/**
 * The media type to send. Browsers report '' for many document types
 * (Markdown, sometimes CSV), so the extension fills the gap.
 */
function attachmentMediaType(file: File): string {
  const fromExtension = DOCUMENT_EXTENSIONS[extensionOf(file.name)]
  if (file.type && file.type !== 'application/octet-stream') {
    return file.type === 'image/jpg' ? 'image/jpeg' : file.type
  }
  return fromExtension ?? 'application/octet-stream'
}

function isReadableDocument(file: File, mediaType: string): boolean {
  return (
    mediaType.startsWith('text/') ||
    DOCUMENT_MEDIA_TYPES.has(mediaType) ||
    extensionOf(file.name) in DOCUMENT_EXTENSIONS
  )
}

/** Build a unique id without depending on `crypto.randomUUID` outside DOM. */
function makeId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID()
  }
  return `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function readFailed(err: unknown, name: string): StageAttachmentResult {
  return {
    ok: false,
    error: {
      code: 'read_failed',
      message: err instanceof Error ? err.message : `Failed to read "${name}".`,
    },
  }
}

/**
 * Read a `File` and produce the staged-attachment shape — validate type and
 * size, compress if it's a large image, and pre-build the server payload.
 * A long screenshot becomes several images, at most `maxPieces`.
 */
export async function stageAttachment(
  file: File,
  maxPieces = MAX_ATTACHMENTS_PER_MESSAGE,
): Promise<StageAttachmentResult> {
  const mediaType = attachmentMediaType(file)
  const name = clampAttachmentName(
    file.name || (mediaType.startsWith('image/') ? 'image' : 'attachment'),
  )

  if (file.size > MAX_ATTACHMENT_BYTES) {
    return {
      ok: false,
      error: {
        code: 'too_large',
        message: `"${name}" is too large (max ${humanBytes(MAX_ATTACHMENT_BYTES)}).`,
      },
    }
  }

  if (isVisionImage(mediaType)) {
    try {
      const { blobs: compressed, tooSmallToRead } = await compressImageIfNeeded(
        file,
        maxPieces,
      )
      const attachments: StagedAttachment[] = []
      for (const [index, blob] of compressed.entries()) {
        const dataUrl = await readAsDataUrl(blob)
        const encodedMediaType = blob.type || mediaType
        const pieceName =
          compressed.length > 1
            ? numberedName(name, index + 1, compressed.length)
            : name
        attachments.push({
          id: makeId(),
          kind: 'image',
          mediaType: encodedMediaType,
          name: pieceName,
          size: blob.size,
          dataUrl,
          payload: {
            kind: 'image',
            mediaType: encodedMediaType,
            dataUrl,
            name: file.name ? pieceName : undefined,
          },
        })
      }
      return {
        ok: true,
        attachments,
        ...(tooSmallToRead && { tooSmallToRead }),
      }
    } catch (err) {
      return readFailed(err, name)
    }
  }

  if (LEGACY_OFFICE.has(extensionOf(name))) {
    return {
      ok: false,
      error: {
        code: 'unsupported_type',
        message: `"${name}" is a legacy Office file. Save it as .${extensionOf(name)}x and attach that.`,
        mediaType,
      },
    }
  }

  if (isReadableDocument(file, mediaType)) {
    try {
      const dataUrl = await readAsDataUrl(file, mediaType)
      return {
        ok: true,
        attachments: [
          {
            id: makeId(),
            kind: 'file',
            mediaType,
            name,
            size: file.size,
            payload: { kind: 'file', mediaType, name, dataUrl },
          },
        ],
      }
    } catch (err) {
      return readFailed(err, name)
    }
  }

  return {
    ok: false,
    error: {
      code: 'unsupported_type',
      message: `"${name}" can't be read (${mediaType || 'unknown type'}). Attach images, PDFs, Word, Excel, PowerPoint, CSV, Markdown, text, JSON or HTML files.`,
      mediaType,
    },
  }
}

/**
 * Stage multiple files at once, enforcing the per-message count and total
 * size. The result partitions successful stages and any errors so the
 * caller can show granular messages.
 *
 * Takes the staged list, not a count: the total-size and duplicate checks
 * need the files themselves.
 */
export async function stageAttachments(
  files: File[],
  existing: readonly StagedAttachment[],
): Promise<{
  staged: StagedAttachment[]
  errors: AttachmentValidationError[]
}> {
  let totalBytes = existing.reduce((sum, item) => sum + item.size, 0)
  const remainingSlots = Math.max(
    0,
    MAX_ATTACHMENTS_PER_MESSAGE - existing.length,
  )
  const staged: StagedAttachment[] = []
  const errors: AttachmentValidationError[] = []

  if (remainingSlots === 0 && files.length > 0) {
    errors.push({
      code: 'too_many',
      message: `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message.`,
    })
    return { staged, errors }
  }

  const overflow = files.length - remainingSlots
  if (overflow > 0) {
    errors.push({
      code: 'too_many',
      message: `Only the first ${remainingSlots} of ${files.length} files were attached (max ${MAX_ATTACHMENTS_PER_MESSAGE}).`,
    })
  }

  const chosen = files.slice(0, remainingSlots)
  for (const [index, file] of chosen.entries()) {
    // The same document dropped twice is skipped. Images are never treated
    // as duplicates: every pasted screenshot is called "image.png".
    const duplicate = [...existing, ...staged].some(
      (item) =>
        item.kind === 'file' &&
        item.name === file.name &&
        item.size === file.size,
    )
    if (duplicate) continue
    // A long screenshot takes only places that no other file needs.
    const slotsLeft =
      MAX_ATTACHMENTS_PER_MESSAGE - existing.length - staged.length
    const waiting = chosen.length - index - 1
    const result = await stageAttachment(file, slotsLeft - waiting)
    if (!result.ok) {
      errors.push(result.error)
      continue
    }
    const addedBytes = result.attachments.reduce(
      (sum, item) => sum + item.size,
      0,
    )
    if (totalBytes + addedBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      errors.push({
        code: 'too_large',
        message: `"${clampAttachmentName(file.name)}" was not attached: one message can carry ${humanBytes(MAX_TOTAL_ATTACHMENT_BYTES)} of files.`,
      })
      continue
    }
    totalBytes += addedBytes
    staged.push(...result.attachments)
    const pieces = result.attachments.length
    const shownName = clampAttachmentName(file.name)
    if (result.tooSmallToRead) {
      const isAlone = existing.length === 0 && files.length === 1
      errors.push({
        code: 'hard_to_read',
        message: `The text in "${shownName}" may be too small to read, because the picture is very long. Attach it ${isAlone ? '' : 'alone, or '}in shorter parts.`,
      })
    }
    if (pieces > 1 && waiting === 0 && pieces === slotsLeft) {
      errors.push({
        code: 'no_places_left',
        message: `"${shownName}" was split into ${pieces} parts so that it can be read. No more files fit in this message.`,
      })
    }
  }

  return { staged, errors }
}

export interface AttachmentStager {
  /** Stages `files` after every earlier call has been validated and committed. */
  add(files: File[]): Promise<{
    staged: StagedAttachment[]
    errors: AttachmentValidationError[]
  }>
}

/**
 * Serializes a composer's adds. Reading a file is async, so two drops (or a
 * paste during a drop) would otherwise each be checked against the same old
 * list and together exceed the count or size cap. Each batch is validated
 * against `current()` only once the previous batch has been committed.
 */
export function createAttachmentStager(options: {
  current: () => readonly StagedAttachment[]
  commit: (next: StagedAttachment[]) => void
}): AttachmentStager {
  let tail: Promise<unknown> = Promise.resolve()
  return {
    add(files) {
      const run = tail.then(async () => {
        const result = await stageAttachments(files, options.current())
        if (result.staged.length > 0) {
          options.commit([...options.current(), ...result.staged])
        }
        return result
      })
      tail = run.catch(() => undefined)
      return run
    },
  }
}

/**
 * Why a staged list cannot be sent as one message, or null when it can. The
 * stager keeps lists within bounds; this is the last check before a send, so
 * a send that would be refused keeps the user's draft instead.
 */
export function attachmentSendError(
  attachments: readonly StagedAttachment[],
): string | null {
  if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message. Remove ${attachments.length - MAX_ATTACHMENTS_PER_MESSAGE} and send again.`
  }
  const total = attachments.reduce((sum, item) => sum + item.size, 0)
  if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
    return `One message can carry ${humanBytes(MAX_TOTAL_ATTACHMENT_BYTES)} of files. Remove some and send again.`
  }
  return null
}

/** The AI SDK file part a staged attachment is sent as. */
export function toFilePart(attachment: StagedAttachment): FileUIPart {
  const { payload } = attachment
  return {
    type: 'file',
    mediaType: payload.mediaType,
    filename: payload.name ?? attachment.name,
    url: payload.dataUrl,
  }
}

function numberedName(name: string, number: number, total: number): string {
  const dot = name.lastIndexOf('.')
  const suffix = ` (${number}/${total})`
  return dot > 0
    ? clampAttachmentName(`${name.slice(0, dot)}${suffix}${name.slice(dot)}`)
    : clampAttachmentName(`${name}${suffix}`)
}

function makeCanvas(
  width: number,
  height: number,
): OffscreenCanvas | HTMLCanvasElement {
  return typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(width, height)
    : Object.assign(document.createElement('canvas'), { width, height })
}

function contextOf(
  canvas: OffscreenCanvas | HTMLCanvasElement,
): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  return canvas.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null
}

async function encodeCanvas(
  canvas: OffscreenCanvas | HTMLCanvasElement,
): Promise<Blob> {
  const outputType = 'image/jpeg'
  return typeof HTMLCanvasElement !== 'undefined' &&
    canvas instanceof HTMLCanvasElement
    ? await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (result) => {
            if (result) resolve(result)
            else reject(new Error('Image compression failed.'))
          },
          outputType,
          0.85,
        )
      })
    : await (canvas as OffscreenCanvas).convertToBlob({
        type: outputType,
        quality: 0.85,
      })
}

interface PreparedImage {
  blobs: Blob[]
  tooSmallToRead?: boolean
}

/** Whether text in an image shrunk to `scale` can no longer be read. */
function isTooSmallToRead(shortEdge: number, scale: number): boolean {
  return (
    scale < IMAGE_MIN_READABLE_SCALE &&
    shortEdge * scale < IMAGE_MIN_READABLE_EDGE
  )
}

/**
 * Splits a very tall or wide image into readable tiles along its long side,
 * instead of shrinking it into a thin strip whose text cannot be read. With
 * fewer `maxPieces` than that takes, the tiles are longer and shrunk more.
 */
async function tileOversizedImage(
  file: File,
  bitmap: ImageBitmap,
  maxPieces: number,
): Promise<PreparedImage> {
  const { width, height } = bitmap
  const vertical = height >= width
  const longEdge = vertical ? height : width
  const shortEdge = vertical ? width : height
  const widest = Math.min(1, IMAGE_TILE_EDGE / shortEdge)
  const tileSource = Math.max(
    Math.floor(IMAGE_TILE_EDGE / widest),
    Math.ceil((longEdge + (maxPieces - 1) * IMAGE_TILE_OVERLAP) / maxPieces),
  )
  const scale = Math.min(widest, IMAGE_TILE_EDGE / tileSource)
  const step = tileSource - IMAGE_TILE_OVERLAP
  const pieces = Math.ceil((longEdge - IMAGE_TILE_OVERLAP) / step)
  const blobs: Blob[] = []
  for (let piece = 0; piece < pieces; piece++) {
    const start = piece * step
    const span = Math.min(tileSource, longEdge - start)
    const targetShort = Math.max(1, Math.round(shortEdge * scale))
    const targetSpan = Math.max(1, Math.round(span * scale))
    const targetWidth = vertical ? targetShort : targetSpan
    const targetHeight = vertical ? targetSpan : targetShort
    const canvas = makeCanvas(targetWidth, targetHeight)
    const ctx = contextOf(canvas)
    if (!ctx) return { blobs: [file] }
    // JPEG has no transparency; white behind a transparent image keeps dark
    // text and lines visible instead of turning them black.
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, targetWidth, targetHeight)
    if (vertical) {
      ctx.drawImage(
        bitmap,
        0,
        start,
        width,
        span,
        0,
        0,
        targetWidth,
        targetHeight,
      )
    } else {
      ctx.drawImage(
        bitmap,
        start,
        0,
        span,
        height,
        0,
        0,
        targetWidth,
        targetHeight,
      )
    }
    blobs.push(await encodeCanvas(canvas))
  }
  return { blobs, tooSmallToRead: isTooSmallToRead(shortEdge, scale) }
}

/**
 * Resize images that are oversized to a sane long-edge cap. A tall or wide
 * screenshot that would become unreadably narrow is split into tiles instead.
 * JPEG/WebP source files are re-encoded to JPEG; other small files and GIFs
 * are passed through untouched.
 */
async function compressImageIfNeeded(
  file: File,
  maxPieces: number,
): Promise<PreparedImage> {
  // An animated GIF would lose its animation on a canvas round trip.
  if (file.type === 'image/gif') return { blobs: [file] }
  // A page of mostly text is a small file however long it is, so only its
  // measures tell whether it has to be split.
  const small = file.size <= IMAGE_PASSTHROUGH_BYTES
  if (small && typeof createImageBitmap !== 'function') return { blobs: [file] }

  const bitmap = await (small
    ? createImageBitmap(file).catch(() => undefined)
    : blobToImageBitmap(file))
  if (!bitmap) return { blobs: [file] }
  try {
    const { width, height } = bitmap
    if (!(width > 0 && height > 0)) return { blobs: [file] }
    const longEdge = Math.max(width, height)
    const shortEdge = Math.min(width, height)
    const scale = Math.min(1, IMAGE_LONG_EDGE_CAP / longEdge)
    const tooSmallToRead = isTooSmallToRead(shortEdge, scale)
    if (tooSmallToRead && maxPieces > 1) {
      return await tileOversizedImage(file, bitmap, maxPieces)
    }
    // The model shrinks a small file that is sent as it is by itself.
    if (small) return { blobs: [file], tooSmallToRead }
    const targetWidth = Math.max(1, Math.round(width * scale))
    const targetHeight = Math.max(1, Math.round(height * scale))

    const canvas = makeCanvas(targetWidth, targetHeight)
    const ctx = contextOf(canvas)
    if (!ctx) return { blobs: [file] }
    // JPEG has no transparency; white behind a transparent image keeps dark
    // text and lines visible instead of turning them black.
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, targetWidth, targetHeight)
    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight)

    const blob = await encodeCanvas(canvas)
    // Re-encoding a small-edge PNG screenshot can grow it; keep the smaller.
    return {
      blobs: [blob.size < file.size || scale < 1 ? blob : file],
      tooSmallToRead,
    }
  } finally {
    bitmap.close?.()
  }
}

async function blobToImageBitmap(blob: Blob): Promise<ImageBitmap> {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(blob)
  }
  // Fallback: load via an Image element and use the canvas decode path.
  const url = URL.createObjectURL(blob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () =>
        reject(new Error('Failed to decode image for compression.'))
      el.src = url
    })
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas 2D context unavailable.')
    ctx.drawImage(img, 0, 0)
    const blobOut = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/png'),
    )
    if (!blobOut) throw new Error('Canvas toBlob returned null.')
    return await createImageBitmap(blobOut)
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** Reads a blob as a data URL, labeled with `mediaType` when the blob has none. */
async function readAsDataUrl(blob: Blob, mediaType?: string): Promise<string> {
  const type = blob.type || mediaType || 'application/octet-stream'
  if (typeof FileReader === 'undefined' || !blob.type) {
    const buffer = await blob.arrayBuffer()
    return `data:${type};base64,${arrayBufferToBase64(buffer)}`
  }
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () =>
      reject(reader.error ?? new Error('FileReader failed to read blob.'))
    reader.readAsDataURL(blob)
  })
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode.apply(
      null,
      Array.from(bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength))),
    )
  }
  return btoa(binary)
}

function humanBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}
