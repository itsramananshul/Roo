/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The Files shelf: what the agent produced, served back to the extension.
 *
 *   GET  /files                  list the tool output dir, newest first
 *   GET  /files/raw?path=<abs>   stream one file (&download=1 to save it)
 *   POST /files/reveal {path}    show it in Finder / Explorer
 *
 * Everything the agent writes (document_pdf, pdf, screenshots, dumps) and
 * every `download` tool capture (in `download-*` subfolders) lives in the
 * tool output dir, so that directory is the only one these routes serve.
 * Paths are canonicalized with realpath before the containment check, so a
 * symlink planted in the folder cannot point the routes elsewhere.
 *
 * `GET /files/raw?path=<abs>` is a contract: inline previews in chat render
 * it directly as an <img>/<iframe> source. Mounted behind
 * requireTrustedAppOrigin like the other extension-only routes.
 */

import { spawn } from 'node:child_process'
import type { Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path'
import { zValidator } from '@hono/zod-validator'
import { mediaTypeForName } from '@roo/browser-mcp/documents/formats'
import { isOtherShare } from '@roo/browser-mcp/documents/read-policy'
import { Hono } from 'hono'
import { z } from 'zod'
import { getToolOutputDir } from '../../lib/data-dir'
import { logger } from '../../lib/logger'
import { fetchPublicBinary } from '../../tools/compute/net'
import type { Env } from '../types'

interface ShelfFile {
  name: string
  path: string
  size: number
  /** Last modification, ISO 8601. */
  mtime: string
  mediaType: string
  /**
   * download  saved by the `download` tool
   * document  a named deliverable (document_pdf, document_pptx, ...)
   * capture   a tool's scratch output (snapshot dumps, screenshots, ...)
   */
  kind: 'download' | 'document' | 'capture'
}

/** Per kind: the many hidden captures must not push documents off the list. */
const MAX_LISTED_PER_KIND = 500
/** Folder depth walked below the output dir; `download-*` folders sit at depth 1. */
const MAX_DEPTH = 2
/** Names from writeTempToolOutputFile: `<tool>-<epoch ms>-<uuid>.<ext>`. */
const CAPTURE_NAME =
  /-\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]+$/i
/** Scratch files written by the crawl and Mac apps tools. */
const CRAWL_STATE_NAME = /^crawl-[0-9a-f]{16}\.state\.json$/
const MAC_APP_SHOT_NAME = /^screenshot-\d{13}\.(?:jpg|png)$/

/** Types a browser could execute as a document on this server's origin. */
const ACTIVE_CONTENT_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/xml',
  'text/xml',
])

const RawQuerySchema = z.object({
  path: z.string().min(1).max(4096),
  download: z.enum(['0', '1', 'true', 'false']).optional(),
})

const RevealSchema = z.object({ path: z.string().min(1).max(4096) })

const PictureQuerySchema = z.object({ url: z.string().min(1).max(4096) })

/** Matches the composer's per-attachment limit. */
const MAX_PICTURE_BYTES = 25 * 1024 * 1024
const PICTURE_TIMEOUT_MS = 10_000
const PICTURE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif'

/** The picture types the composer attaches as images, from their first bytes. */
function pictureType(bytes: Uint8Array): string | null {
  const starts = (prefix: number[]) =>
    bytes.length >= prefix.length &&
    prefix.every((byte, index) => bytes[index] === byte)
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png'
  }
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (starts([0x47, 0x49, 0x46, 0x38])) return 'image/gif'
  if (
    bytes.length >= 12 &&
    starts([0x52, 0x49, 0x46, 0x46]) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

class FileAccessError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404,
  ) {
    super(message)
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  )
}

/** Canonical path of a regular file inside the tool output dir, or a FileAccessError. */
async function resolveShelfFile(
  inputPath: string,
  outputRoot: string,
  platform: NodeJS.Platform,
): Promise<{ path: string; size: number; mtimeMs: number }> {
  if (!isAbsolute(inputPath)) {
    throw new FileAccessError('Path must be absolute', 400)
  }
  if (platform === 'win32' && isOtherShare(inputPath, outputRoot)) {
    throw new FileAccessError(
      'Only files in the agent output folder can be opened',
      403,
    )
  }
  let path: string
  try {
    path = await realpath(resolve(inputPath))
  } catch {
    throw new FileAccessError('File not found', 404)
  }
  if (!isInside(outputRoot, path)) {
    throw new FileAccessError(
      'Only files in the agent output folder can be opened',
      403,
    )
  }
  const info = await stat(path)
  if (!info.isFile()) throw new FileAccessError('Not a file', 404)
  return { path, size: info.size, mtimeMs: info.mtimeMs }
}

async function listShelfFiles(outputRoot: string): Promise<ShelfFile[]> {
  const files: ShelfFile[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = (await readdir(dir, { withFileTypes: true })) as Dirent[]
    } catch {
      return
    }
    for (const entry of entries) {
      const name = String(entry.name)
      // Hidden files and Chromium's unfinished download parts are not files yet.
      if (name.startsWith('.') || name.toLowerCase().endsWith('.crdownload'))
        continue
      const full = join(dir, name)
      // Symlinks are skipped outright: the shelf lists what tools wrote.
      if (entry.isDirectory() && depth < MAX_DEPTH) {
        await walk(full, depth + 1)
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => null)
        if (!info) continue
        const folder = basename(dirname(full))
        const isCapture =
          CAPTURE_NAME.test(name) ||
          CRAWL_STATE_NAME.test(name) ||
          (folder === 'mac-apps' && MAC_APP_SHOT_NAME.test(name))
        files.push({
          name,
          path: full,
          size: info.size,
          mtime: new Date(info.mtimeMs).toISOString(),
          mediaType: mediaTypeForName(name),
          kind: folder.startsWith('download-')
            ? 'download'
            : isCapture
              ? 'capture'
              : 'document',
        })
      }
    }
  }
  await walk(outputRoot, 0)
  const listed = { download: 0, document: 0, capture: 0 }
  return files
    .sort((a, b) => b.mtime.localeCompare(a.mtime))
    .filter((file) => ++listed[file.kind] <= MAX_LISTED_PER_KIND)
}

/** RFC 6266 Content-Disposition with an ASCII fallback and a UTF-8 name. */
function contentDisposition(type: 'inline' | 'attachment', name: string) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

function revealCommand(
  path: string,
): { command: string; args: string[] } | undefined {
  if (process.platform === 'darwin')
    return { command: 'open', args: ['-R', path] }
  if (process.platform === 'win32') {
    // "/select," and the path as separate argv entries survive Node's
    // Windows quoting of paths with spaces.
    return { command: 'explorer.exe', args: ['/select,', path] }
  }
  if (process.platform === 'linux') {
    // No standard "select this file"; open the folder that holds it.
    return { command: 'xdg-open', args: [dirname(path)] }
  }
  return undefined
}

export function createFilesRoutes(
  options: {
    getOutputDir?: () => Promise<string>
    platform?: NodeJS.Platform
    /** Test seam for the public picture loader. */
    fetchPicture?: (
      url: string,
    ) => Promise<{ status: number; bytes: Uint8Array }>
  } = {},
) {
  const getOutputDir = options.getOutputDir ?? getToolOutputDir
  const platform = options.platform ?? process.platform
  const fetchPicture =
    options.fetchPicture ??
    ((url: string) =>
      fetchPublicBinary(url, {
        timeoutMs: PICTURE_TIMEOUT_MS,
        maxBytes: MAX_PICTURE_BYTES,
        accept: PICTURE_ACCEPT,
      }))

  return new Hono<Env>()
    .get('/', async (c) => {
      const outputRoot = await getOutputDir()
      return c.json({ files: await listShelfFiles(outputRoot) })
    })
    .get('/raw', zValidator('query', RawQuerySchema), async (c) => {
      const query = c.req.valid('query')
      let file: Awaited<ReturnType<typeof resolveShelfFile>>
      try {
        file = await resolveShelfFile(
          query.path,
          await getOutputDir(),
          platform,
        )
      } catch (error) {
        if (error instanceof FileAccessError) {
          return c.json({ error: error.message }, error.status)
        }
        throw error
      }
      const name = basename(file.path)
      const mediaType = mediaTypeForName(name)
      const download = query.download === '1' || query.download === 'true'
      const headers = new Headers({
        'Content-Type': mediaType.startsWith('text/')
          ? `${mediaType}; charset=utf-8`
          : mediaType,
        'Content-Length': String(file.size),
        'Content-Disposition': contentDisposition(
          download ? 'attachment' : 'inline',
          name,
        ),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Last-Modified': new Date(file.mtimeMs).toUTCString(),
      })
      // Downloaded pages are untrusted. Served from this loopback origin,
      // which the API trusts, a script in one could call the API. The CSP
      // sandbox gives the document an opaque origin and no scripts.
      if (ACTIVE_CONTENT_TYPES.has(mediaType)) {
        headers.set(
          'Content-Security-Policy',
          "sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:",
        )
      }
      return new Response(Bun.file(file.path).stream(), { headers })
    })
    .get('/picture', zValidator('query', PictureQuerySchema), async (c) => {
      const { url: rawUrl } = c.req.valid('query')
      let url: URL
      try {
        url = new URL(rawUrl)
      } catch {
        return c.json({ error: 'Not a valid picture address.' }, 400)
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return c.json({ error: 'Only web pictures can be loaded.' }, 400)
      }
      if (url.username || url.password) {
        return c.json(
          { error: 'Picture addresses with sign-in are not loaded.' },
          400,
        )
      }
      try {
        const picture = await fetchPicture(url.toString())
        if (picture.status < 200 || picture.status >= 300) {
          return c.json(
            { error: `The picture server answered HTTP ${picture.status}.` },
            502,
          )
        }
        const mediaType = pictureType(picture.bytes)
        if (!mediaType) {
          return c.json(
            { error: 'That address did not return a picture.' },
            415,
          )
        }
        return new Response(Buffer.from(picture.bytes), {
          headers: {
            'Content-Type': mediaType,
            'Content-Length': String(picture.bytes.byteLength),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        })
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Could not load the picture.'
        return c.json({ error: message }, 502)
      }
    })
    .post('/reveal', zValidator('json', RevealSchema), async (c) => {
      let file: Awaited<ReturnType<typeof resolveShelfFile>>
      try {
        file = await resolveShelfFile(
          c.req.valid('json').path,
          await getOutputDir(),
          platform,
        )
      } catch (error) {
        if (error instanceof FileAccessError) {
          return c.json({ error: error.message }, error.status)
        }
        throw error
      }
      const reveal = revealCommand(file.path)
      if (!reveal) {
        return c.json(
          { error: 'Reveal is not supported on this platform' },
          501,
        )
      }
      // Arguments are passed as argv, never through a shell. The child is
      // detached: Finder/Explorer outlive the request.
      const child = spawn(reveal.command, reveal.args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
      child.on('error', (error) =>
        logger.warn('Reveal in file manager failed', { error: error.message }),
      )
      child.unref()
      return c.json({ revealed: true })
    })
}
