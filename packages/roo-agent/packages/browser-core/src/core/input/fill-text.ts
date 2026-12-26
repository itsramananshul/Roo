import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { readFieldText, readFocusedFieldText } from './field'
import { typeText } from './keyboard'

/**
 * Types a `fill` value into the field that has the keyboard. Filling enters
 * text and must not act on the page, but a line break typed as the Enter key
 * does: in a one-line field it submits the form.
 */
export async function typeFillText(
  keys: ProtocolApi,
  session: ProtocolApi,
  backendNodeId: number,
  value: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!/[\r\n]/.test(value)) return typeText(keys, value, signal)
  const field =
    (await readFieldText(session, backendNodeId).catch(() => null)) ??
    (await readFocusedFieldText(keys).catch(() => null))
  await typeText(
    keys,
    field?.kind === 'input' ? asOneLine(value) : value,
    signal,
  )
}

/** Line breaks as the browser puts them in a one-line field: spaces, none at the end. */
function asOneLine(value: string): string {
  return value.replace(/[\r\n]+$/, '').replace(/\r\n?|\n/g, ' ')
}
