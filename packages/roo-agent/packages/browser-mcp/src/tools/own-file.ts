import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isOtherShare, isPathInside } from '../documents/read-policy'
import { getToolOutputDir } from '../tool-output-dir'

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

/**
 * The file behind a tab that shows one of Roo's own files
 * (`/files/raw?path=<abs>` on Roo's server), or undefined for any other URL.
 *
 * Tools read it from disk: Roo's server refuses a fetch() made inside such a
 * tab, because another extension can inject one there. As on the server, only
 * a file whose real path is in the tool output folder counts.
 *
 * Any web page can name such an address, for example as its video. What is in
 * the file must never be put into a page that is not Roo's own.
 */
export async function ownFile(
  url: string,
  platform: NodeJS.Platform = process.platform,
): Promise<OwnFile | undefined> {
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
  const asked = searchParams.get('path')
  if (!asked || !isAbsolute(asked)) return undefined
  const outputDir = await getToolOutputDir()
  if (platform === 'win32' && isOtherShare(asked, outputDir)) return undefined
  const path = await realpath(asked).catch(() => undefined)
  if (!path || !isPathInside(outputDir, path)) return undefined
  const info = await stat(path)
  return info.isFile() ? { path, size: info.size } : undefined
}
