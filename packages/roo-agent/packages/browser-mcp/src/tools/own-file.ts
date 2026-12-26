import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isPathInside } from '../documents/read-policy'
import { getToolOutputDir } from '../tool-output-dir'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * The file behind a tab that shows one of Roo's own files
 * (`/files/raw?path=<abs>` on Roo's server), or undefined for any other URL.
 *
 * Tools read it from disk: Roo's server refuses a fetch() made inside such a
 * tab, because another extension can inject one there. As on the server, only
 * a file whose real path is in the tool output folder counts.
 */
export async function ownFile(
  url: string,
): Promise<{ path: string; size: number } | undefined> {
  if (!URL.canParse(url)) return undefined
  const { hostname, pathname, searchParams } = new URL(url)
  if (!LOOPBACK_HOSTS.has(hostname) || pathname !== '/files/raw') {
    return undefined
  }
  const asked = searchParams.get('path')
  if (!asked || !isAbsolute(asked)) return undefined
  const path = await realpath(asked).catch(() => undefined)
  if (!path || !isPathInside(await getToolOutputDir(), path)) return undefined
  const info = await stat(path)
  return info.isFile() ? { path, size: info.size } : undefined
}
