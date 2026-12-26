import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { callOnElement } from './geometry'

/**
 * Throws when a file input takes one file and several are given. The browser
 * hands the page all of them, which no user could do: the site then keeps one,
 * or fails, while the upload looked complete.
 */
export async function assertTakesFiles(
  session: ProtocolApi,
  backendNodeId: number,
  count: number,
): Promise<void> {
  if (count < 2) return
  const single = await callOnElement(
    session,
    backendNodeId,
    "function(){return this.type==='file'&&!this.multiple&&!this.webkitdirectory}",
  )
  if (single === true) {
    throw new Error(
      `this file input takes one file, but ${count} were given, so none was sent. Upload one.`,
    )
  }
}
