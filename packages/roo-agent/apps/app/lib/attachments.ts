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

export type StageAttachmentResult =
  | { ok: true; attachment: StagedAttachment }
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
 */
export async function stageAttachment(
  file: File,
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
      const compressed = await compressImageIfNeeded(file)
      const dataUrl = await readAsDataUrl(compressed)
      const encodedMediaType = compressed.type || mediaType
      return {
        ok: true,
        attachment: {
          id: makeId(),
          kind: 'image',
          mediaType: encodedMediaType,
          name,
          size: compressed.size,
          dataUrl,
          payload: {
            kind: 'image',
            mediaType: encodedMediaType,
            dataUrl,
            name: file.name ? name : undefined,
          },
        },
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
        attachment: {
          id: makeId(),
          kind: 'file',
          mediaType,
          name,
          size: file.size,
          payload: { kind: 'file', mediaType, name, dataUrl },
        },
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

  for (const file of files.slice(0, remainingSlots)) {
    // The same document dropped twice is skipped. Images are never treated
    // as duplicates: every pasted screenshot is called "image.png".
    const duplicate = [...existing, ...staged].some(
      (item) =>
        item.kind === 'file' &&
        item.name === file.name &&
        item.size === file.size,
    )
    if (duplicate) continue
    const result = await stageAttachment(file)
    if (!result.ok) {
      errors.push(result.error)
      continue
    }
    if (totalBytes + result.attachment.size > MAX_TOTAL_ATTACHMENT_BYTES) {
      errors.push({
        code: 'too_large',
        message: `"${result.attachment.name}" was not attached: one message can carry ${humanBytes(MAX_TOTAL_ATTACHMENT_BYTES)} of files.`,
      })
      continue
    }
    totalBytes += result.attachment.size
    staged.push(result.attachment)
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

/**
 * Resize images that are oversized to a sane long-edge cap. JPEG/WebP
 * source files are re-encoded to JPEG; PNGs/GIFs that are already small
 * are passed through untouched.
 */
async function compressImageIfNeeded(file: File): Promise<Blob> {
  // Cheap path: small files don't need any transform.
  if (file.size <= IMAGE_PASSTHROUGH_BYTES) return file
  // An animated GIF would lose its animation on a canvas round trip.
  if (file.type === 'image/gif') return file

  const bitmap = await blobToImageBitmap(file)
  const { width, height } = bitmap
  const longEdge = Math.max(width, height)
  const scale = Math.min(1, IMAGE_LONG_EDGE_CAP / longEdge)
  const targetWidth = Math.max(1, Math.round(width * scale))
  const targetHeight = Math.max(1, Math.round(height * scale))

  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(targetWidth, targetHeight)
      : Object.assign(document.createElement('canvas'), {
          width: targetWidth,
          height: targetHeight,
        })

  const ctx = canvas.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null
  if (!ctx) {
    bitmap.close?.()
    return file
  }
  // JPEG has no transparency; white behind a transparent image keeps dark
  // text and lines visible instead of turning them black.
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, targetWidth, targetHeight)
  ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight)
  bitmap.close?.()

  const outputType = 'image/jpeg'
  const blob =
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
  // Re-encoding a small-edge PNG screenshot can grow it; keep the smaller.
  return blob.size < file.size || scale < 1 ? blob : file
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
