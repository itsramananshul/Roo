/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Turns composer attachments into something a model can actually read.
 *
 * This is the thin chat adapter over the shared document reader in
 * `@roo/browser-mcp/documents/extract` (the same core the
 * `document_read` tool uses):
 *
 *   image + vision model      -> stays an image part (file part on the message)
 *   image + text-only model   -> OCR text and pixel dimensions in the prompt
 *   PDF / Office / text / ... -> extracted text in the prompt (scanned PDFs
 *                                are OCR'd natively)
 *   unreadable                -> listed with a reason, never silently dropped
 *
 * OCR may stage bytes in a private temp dir that is removed before the call
 * returns. Nothing is silently cut: a document longer than its share of the
 * prompt is inlined in part, and its full extracted text is saved to a Roo
 * output file granted to this agent session, which the prompt names along
 * with the `document_read` offset to continue from. Both the native agent
 * path and the ACP path in chat-service.ts call this.
 */

import {
  type ExtractedDocument,
  extractDocument,
  UnsupportedDocumentError,
} from '@roo/browser-mcp/documents/extract'
import { normalizeMediaType } from '@roo/browser-mcp/documents/formats'
import { setDocumentReadScope } from '@roo/browser-mcp/documents/read-policy'
import { withLineBreaks } from '@roo/browser-mcp/documents/tables'
import {
  type BrowserOutputFileAccess,
  withBrowserOutputFileAccess,
  writeTempToolOutputFile,
} from '@roo/browser-mcp/output-file'
import type { FileUIPart, UIMessage } from 'ai'
import { expandHome } from '../lib/expand-home'
import { rememberAttachedFile } from '../lib/page-access/attached-files'

export interface RawAttachment {
  /** Optional display name, used in the prompt and the skipped list. */
  name?: string
  mediaType: string
  /** A data URL or raw base64. */
  data: string
}

export interface PreparedImage {
  name: string
  mediaType: string
  dataUrl: string
}

export interface PreparedDocument {
  name: string
  mediaType: string
  /** The original file as a data URL, for showing and resending it. */
  url: string
  text: string
  /** Prompt attributes describing how the text was obtained. */
  details: Record<string, string>
}

export interface PreparedAttachments {
  images: PreparedImage[]
  documents: PreparedDocument[]
  /** Files that could not be read, with a short reason for the model. */
  skipped: Array<{ name: string; mediaType: string; reason: string }>
}

/**
 * How much of each document, and of all documents together, is inlined in
 * the prompt. A prompt-size bound, not a reading limit: the rest of a longer
 * document is saved to a file the agent pages through with `document_read`.
 */
const MAX_DOCUMENT_CHARS = 50_000
const MAX_TOTAL_CHARS = 120_000
/** Per-file bound; matches the composer's limit and the chat schema cap. */
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
/** Image types every vision-capable provider accepts as image input. */
const VISION_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])

export async function prepareAttachments(
  attachments: readonly RawAttachment[],
  options: {
    imagesSupported: boolean
    signal?: AbortSignal
    /**
     * The agent session's output-file grants. A document's full text saved
     * for paging is recorded here so `document_read` may open it, and the
     * attached files are remembered so uploading one needs no question.
     */
    outputFileAccess?: BrowserOutputFileAccess
  },
): Promise<PreparedAttachments> {
  const images: PreparedImage[] = []
  const documents: PreparedDocument[] = []
  const skipped: PreparedAttachments['skipped'] = []
  let totalChars = 0

  for (const [index, attachment] of attachments.entries()) {
    const mediaType = attachmentMediaType(attachment)
    const name = attachment.name?.trim() || `attachment-${index + 1}`

    let bytes: Uint8Array
    try {
      bytes = decodeAttachment(attachment.data)
    } catch {
      skipped.push({ name, mediaType, reason: 'the file could not be decoded' })
      continue
    }
    if (options.outputFileAccess) {
      rememberAttachedFile(options.outputFileAccess, bytes)
    }
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      skipped.push({ name, mediaType, reason: 'the file is larger than 25 MB' })
      continue
    }

    if (mediaType.startsWith('image/')) {
      if (options.imagesSupported && VISION_IMAGE_TYPES.has(mediaType)) {
        images.push({
          name,
          mediaType,
          dataUrl: toDataUrl(mediaType, attachment.data),
        })
        continue
      }
      // A text-only model (or a format vision APIs reject, such as HEIC or
      // TIFF) still gets what is legible in the image, via OCR.
    }

    let extracted: ExtractedDocument
    try {
      extracted = await extractDocument(
        { bytes, name, mediaType },
        { signal: options.signal },
      )
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error
      skipped.push({
        name,
        mediaType,
        reason:
          error instanceof UnsupportedDocumentError
            ? error.message
            : `could not be read (${error instanceof Error ? error.message : String(error)})`,
      })
      continue
    }

    const remaining = Math.max(0, MAX_TOTAL_CHARS - totalChars)
    const limit = Math.min(MAX_DOCUMENT_CHARS, remaining)
    const details = documentDetails(extracted)
    const body = await inlineDocument(
      withLineBreaks(documentText(extracted, options.imagesSupported)),
      limit,
      details,
      options.outputFileAccess,
    )
    totalChars += Math.min(body.length, limit)
    documents.push({
      name,
      mediaType: extracted.mediaType,
      url: toDataUrl(extracted.mediaType, attachment.data),
      text: body,
      details,
    })
  }

  return { images, documents, skipped }
}

/**
 * The part of a document's text that goes in the prompt. When the text is
 * longer than `limit`, the full text is saved to a Roo output file granted
 * to the agent session, and `details` tell the model where it is and the
 * `document_read` line offset to continue from, so nothing is silently cut.
 */
async function inlineDocument(
  text: string,
  limit: number,
  details: Record<string, string>,
  outputFileAccess: BrowserOutputFileAccess | undefined,
): Promise<string> {
  const body = text.slice(0, limit)
  if (text.length <= body.length) return body
  details.shown = `first ${body.length} of ${text.length} characters`
  try {
    const path = await withBrowserOutputFileAccess(outputFileAccess, () =>
      writeTempToolOutputFile({
        toolName: 'attachment',
        extension: 'txt',
        content: text,
      }),
    )
    // document_read pages by line; continue at the line the excerpt cut
    // into, so nothing between the excerpt and the next page is missed.
    const nextLine = body ? body.split('\n').length : 1
    details.full_text = path
    details.more = `the rest is not shown here: read the full_text file with document_read from offset ${nextLine}, continuing with the offset each result gives`
  } catch (error) {
    details.more = `the rest could not be saved for reading (${error instanceof Error ? error.message : String(error)})`
  }
  return body || '[Not inlined: earlier attachments fill the prompt.]'
}

/** The text the model sees, with an explicit statement when there is none. */
function documentText(
  extracted: ExtractedDocument,
  imagesSupported: boolean,
): string {
  const notes = extracted.notes.map((note) => `[Note: ${note}]`)
  if (extracted.format === 'image') {
    const size = extracted.image
      ? `${extracted.image.width}x${extracted.image.height} px`
      : 'unknown size'
    const header = imagesSupported
      ? `[Image, ${size}. This image format (${extracted.mediaType}) could not be shown; PNG or JPEG works. Below is the text recognized in it.]`
      : `[Image, ${size}. The selected model cannot see images; below is the text recognized in it.]`
    const body =
      extracted.ocr.status === 'used'
        ? extracted.text.trim() || '[No text was found in the image.]'
        : `[The image text could not be read: ${extracted.ocr.detail ?? 'OCR unavailable on this platform'}.]`
    return [header, ...notes, body].join('\n')
  }
  const body =
    extracted.text.trim() || '[The document contains no extractable text.]'
  return [...notes, body].join('\n')
}

function documentDetails(extracted: ExtractedDocument): Record<string, string> {
  const details: Record<string, string> = { format: extracted.format }
  if (extracted.pageCount !== undefined) {
    details.pages = String(extracted.pageCount)
  }
  if (extracted.image) {
    details.dimensions = `${extracted.image.width}x${extracted.image.height}`
  }
  if (extracted.ocr.status !== 'not-needed') details.ocr = extracted.ocr.status
  return details
}

/** Renders extracted documents as a prompt block. Empty when there are none. */
export function formatAttachmentsForPrompt(
  prepared: PreparedAttachments,
): string {
  const sections: string[] = []
  for (const document of prepared.documents) {
    const attributes = Object.entries(document.details)
      .map(([key, value]) => ` ${key}="${escapeAttribute(value)}"`)
      .join('')
    // A document quoting our closing tag must not end the block early, and
    // one quoting the user's tag must not read as the user's own words.
    const text = document.text
      .replace(/<\/attachment/gi, '<\\/attachment')
      .replace(/<(\/?USER_QUERY)/gi, '<\\$1')
    sections.push(
      `<attachment name="${escapeAttribute(document.name)}" type="${escapeAttribute(document.mediaType)}"${attributes}>\n${text}\n</attachment>`,
    )
  }
  for (const skip of prepared.skipped) {
    sections.push(
      `<attachment name="${escapeAttribute(skip.name)}" type="${escapeAttribute(skip.mediaType)}" unreadable="${escapeAttribute(skip.reason)}" />`,
    )
  }
  if (sections.length === 0) return ''
  return `\n\n<attachments>\n${sections.join('\n')}\n</attachments>`
}

/**
 * Metadata on a user message: the prompt block of the documents sent with it.
 * The message shows only what the user typed, and a model provider is sent the
 * whole chat every time, so later turns take the documents from here.
 */
export interface AttachedDocumentsMetadata {
  attachedDocuments?: string
}

/** A file part for a document, marked so the model prompt leaves it out. */
export type DocumentFilePart = FileUIPart & { rooDocument: true }

/** The file part a saved document message shows and resends. */
export function documentFilePart(document: PreparedDocument): DocumentFilePart {
  return {
    type: 'file',
    mediaType: document.mediaType,
    url: document.url,
    filename: document.name,
    rooDocument: true,
  }
}

/** File parts for the non-image attachments of a request not yet read. */
export function documentFileParts(
  attachments: readonly RawAttachment[],
  options: { includeVisionImages?: boolean } = {},
): DocumentFilePart[] {
  return attachments
    .map((attachment, index) => ({ attachment, index }))
    .filter(
      ({ attachment }) =>
        options.includeVisionImages || !isVisionImage(attachment),
    )
    .map(({ attachment, index }) => {
      const mediaType = attachmentMediaType(attachment)
      return {
        type: 'file' as const,
        mediaType,
        url: toDataUrl(mediaType, attachment.data),
        filename: attachment.name?.trim() || `attachment-${index + 1}`,
        rooDocument: true as const,
      }
    })
}

/** Copies for the model with document file parts left out; their text is sent instead. */
export function withoutDocumentFileParts(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    if (!Array.isArray(message.parts)) return message
    const parts = message.parts.filter((entry) => {
      const part = entry as unknown as Record<string, unknown> | null
      if (!part || typeof part !== 'object') return true
      if (part.type !== 'file') return true
      return (
        part.rooDocument !== true &&
        typeof part.mediaType === 'string' &&
        part.mediaType.startsWith('image/')
      )
    })
    return parts.length === message.parts.length
      ? message
      : { ...message, parts }
  })
}

export function withAttachedDocumentsMetadata<T extends { metadata?: unknown }>(
  message: T,
  attachedDocuments: string,
): T {
  if (!attachedDocuments) return message
  return {
    ...message,
    metadata: {
      ...(message.metadata as object | undefined),
      attachedDocuments,
    },
  } as T
}

export function attachedDocumentsOf(message: UIMessage | undefined): string {
  const metadata = message?.metadata as
    | { attachedDocuments?: unknown }
    | null
    | undefined
  const documents = metadata?.attachedDocuments
  return typeof documents === 'string' ? documents : ''
}

/** Copies for the model, with the documents each message was sent with. */
export function withAttachedDocuments(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    const text = message.role === 'user' ? attachedDocumentsOf(message) : ''
    if (!text) return message
    return { ...message, parts: [...message.parts, { type: 'text', text }] }
  })
}

/**
 * Tells the document tools which mode and workspace this agent session runs
 * in, keyed by its output grants (see browser-mcp documents/read-policy.ts).
 * Called once per turn, next to attachment preparation, by both chat paths.
 */
export function scopeDocumentReads(
  access: BrowserOutputFileAccess | undefined,
  scope: { readOnly: boolean; workspaceDir?: string },
): void {
  const { workspaceDir } = scope
  setDocumentReadScope(access, {
    ...scope,
    workspaceDir: workspaceDir && expandHome(workspaceDir),
  })
}

/** A picture that a vision model is sent as it is. */
export function isVisionImage(attachment: RawAttachment): boolean {
  return VISION_IMAGE_TYPES.has(attachmentMediaType(attachment))
}

/** The claimed media type, falling back to the data URL header when the claim is generic. */
function attachmentMediaType(attachment: RawAttachment): string {
  const claimed = normalizeMediaType(attachment.mediaType)
  if (claimed !== 'application/octet-stream') {
    return claimed === 'image/jpg' ? 'image/jpeg' : claimed
  }
  if (!attachment.data.startsWith('data:')) return claimed
  const header = attachment.data.slice(5, attachment.data.indexOf(','))
  return normalizeMediaType(header.split(';')[0])
}

function decodeAttachment(data: string): Uint8Array {
  const base64 = data.startsWith('data:')
    ? data.slice(data.indexOf(',') + 1)
    : data
  if (!/^[A-Za-z0-9+/=\s_-]*$/.test(base64.slice(0, 4096))) {
    throw new Error('not base64')
  }
  return Uint8Array.from(Buffer.from(base64, 'base64'))
}

function toDataUrl(mediaType: string, data: string): string {
  if (data.startsWith('data:')) return data
  return `data:${mediaType};base64,${data}`
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
}
