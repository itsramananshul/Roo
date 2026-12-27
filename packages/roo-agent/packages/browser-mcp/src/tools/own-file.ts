import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import {
  isOtherShare,
  isPathInside,
  OTHER_CONVERSATION,
} from '../documents/read-policy'
import { getToolOutputDir } from '../tool-output-dir'
import {
  type BrowserOutputFileAccess,
  currentBrowserOutputFileAccess,
} from './output-file'

/** A file in the tool output folder, to be read from disk. */
export interface OwnFile {
  path: string
  size: number
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

let serverPort: string | undefined

/** Called by the server with the port it serves; undefined: no own files. */
export function setOwnServerPort(port: number | undefined): void {
  serverPort = port === undefined ? undefined : String(port)
}

/** Files shown by the tabs the user gave a conversation. */
const givenTabs = new WeakMap<BrowserOutputFileAccess, Set<string>>()

/**
 * The user sent a message with these tabs, so the conversation may read a file
 * of Roo's own that one of them shows, wherever it was made.
 */
export function giveTabs(
  access: BrowserOutputFileAccess,
  urls: readonly string[],
): void {
  const given = givenTabs.get(access) ?? new Set()
  for (const url of urls) {
    const path = rawPath(url)
    if (path) given.add(path)
  }
  givenTabs.set(access, given)
}

/** The path in an address of `/files/raw` on Roo's server. */
function rawPath(url: string): string | undefined {
  if (serverPort === undefined || !URL.canParse(url)) return undefined
  const { protocol, hostname, port, pathname, searchParams } = new URL(url)
  if (
    protocol !== 'http:' ||
    !LOOPBACK_HOSTS.has(hostname) ||
    port !== serverPort ||
    pathname !== '/files/raw'
  ) {
    return undefined
  }
  const path = searchParams.get('path')
  return path && isAbsolute(path) ? path : undefined
}

/**
 * The file behind a tab that shows one of Roo's own files
 * (`/files/raw?path=<abs>` on Roo's server), or undefined for any other URL.
 *
 * Tools read it from disk: Roo's server refuses a fetch() made inside such a
 * tab, because another extension can inject one there. As on the server, only
 * a file whose real path is in the tool output folder counts.
 *
 * As in read-policy.ts, a conversation reads only the files it made itself, or
 * was given by the user in a tab. For any other this throws, because fetching
 * the address instead could get the file after all.
 *
 * Any web page can name such an address, for example as its video. What is in
 * the file must never be put into a page that is not Roo's own.
 */
export async function ownFile(
  url: string,
  platform: NodeJS.Platform = process.platform,
): Promise<OwnFile | undefined> {
  const asked = rawPath(url)
  if (!asked) return undefined
  const outputDir = await getToolOutputDir()
  if (platform === 'win32' && isOtherShare(asked, outputDir)) return undefined
  const path = await realpath(asked).catch(() => undefined)
  if (!path || !isPathInside(outputDir, path)) return undefined
  const info = await stat(path)
  if (!info.isFile()) return undefined
  const access = currentBrowserOutputFileAccess()
  if (
    access &&
    !access.paths.has(path) &&
    !access.paths.has(asked) &&
    !givenTabs.get(access)?.has(asked)
  ) {
    throw new Error(OTHER_CONVERSATION)
  }
  return { path, size: info.size }
}
