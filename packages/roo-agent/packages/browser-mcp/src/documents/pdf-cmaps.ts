/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { readFile } from 'node:fs/promises'
import { brotliDecompressSync } from 'node:zlib'
import { PDF_CMAPS_BROTLI_BASE64 } from './pdf-cmaps.generated'

interface BinaryDataRequest {
  kind: string
  filename: string
}

interface FactoryOptions {
  cMapUrl?: string | null
  standardFontDataUrl?: string | null
  wasmUrl?: string | null
}

let cmaps: Map<string, Uint8Array> | undefined

/**
 * The CMap tables pdf.js needs for standard Asian encodings. They travel
 * inside the server bundle because a compiled server has no pdfjs-dist files
 * beside it.
 */
function loadCMaps(): Map<string, Uint8Array> {
  if (cmaps) return cmaps
  const compressed = Buffer.from(
    PDF_CMAPS_BROTLI_BASE64.replace(/\s+/g, ''),
    'base64',
  )
  const bytes = new Uint8Array(brotliDecompressSync(compressed))
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const decoder = new TextDecoder()
  let at = 0
  const count = view.getUint16(at)
  at += 2
  const loaded = new Map<string, Uint8Array>()
  for (let index = 0; index < count; index++) {
    const nameLength = bytes[at] ?? 0
    at += 1
    const name = decoder.decode(bytes.subarray(at, at + nameLength))
    at += nameLength
    const dataLength = view.getUint32(at)
    at += 4
    loaded.set(name, bytes.subarray(at, at + dataLength))
    at += dataLength
  }
  cmaps = loaded
  return loaded
}

/** pdf.js binary data source that serves the built-in CMaps. */
export class EmbeddedCMapBinaryDataFactory {
  readonly #standardFontDataUrl: string | null
  readonly #wasmUrl: string | null

  constructor(options: FactoryOptions = {}) {
    this.#standardFontDataUrl = options.standardFontDataUrl ?? null
    this.#wasmUrl = options.wasmUrl ?? null
  }

  async fetch({ kind, filename }: BinaryDataRequest): Promise<Uint8Array> {
    if (kind === 'cMapUrl') {
      const cmap =
        loadCMaps().get(filename) ?? loadCMaps().get(`${filename}.bcmap`)
      if (!cmap) throw new Error(`Unable to load CMap data: ${filename}`)
      return cmap
    }
    const baseUrl =
      kind === 'standardFontDataUrl'
        ? this.#standardFontDataUrl
        : kind === 'wasmUrl'
          ? this.#wasmUrl
          : null
    if (!baseUrl) {
      throw new Error(`Ensure that the \`${kind}\` API parameter is provided.`)
    }
    return new Uint8Array(await readFile(`${baseUrl}${filename}`))
  }
}
