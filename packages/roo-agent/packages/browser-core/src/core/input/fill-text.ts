import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { FrameId } from '../connection'
import { pasteIntoCodeEditor } from './code-editor'
import { ownWorldHandle } from './element-origin'
import { enterText } from './enter-text'
import { readFieldText, readFocusedFieldText } from './field'
import { callOnElement, resolveObjectId } from './geometry'
import { modifierBitmask, pressKeysFor } from './keyboard'

/**
 * Types a `fill` value into the field that has the keyboard. Filling enters
 * text and must not act on the page, but a line break typed as the Enter key
 * does: in a one-line field it submits the form, in a chat box it sends the
 * lines so far, in an open suggestion list it picks an entry.
 */
export async function typeFillText(
  keys: ProtocolApi,
  session: ProtocolApi,
  backendNodeId: number,
  value: string,
  signal?: AbortSignal,
): Promise<void> {
  // The Tab key would leave the field and lose the rest of the value.
  const type = (text: string) =>
    pressKeysFor(keys, text, signal, { tabsAsText: true })
  // Rich-text editors turn typed "1. " and "- " into lists, and code editors
  // indent after Enter; a paste goes in as literal text, in one piece.
  const hasBreak = /[\r\n]/.test(value)
  signal?.throwIfAborted()
  if (await pasteIntoCodeEditor(session, value, { singleLine: !hasBreak })) {
    return
  }
  if (!hasBreak) return type(value)
  const field =
    (await readFieldText(session, backendNodeId).catch(() => null)) ??
    (await readFocusedFieldText(keys).catch(() => null))
  if (field?.kind === 'input') return type(asOneLine(value))

  const lineBreak =
    field?.kind === 'textarea'
      ? insertLineBreak
      : field && !(await isCodeEditor(session, backendNodeId))
        ? pressShiftEnter
        : undefined
  if (!lineBreak) return type(value)
  for (const [i, line] of value.split(/\r\n?|\n/).entries()) {
    signal?.throwIfAborted()
    if (i > 0) await lineBreak(keys)
    await type(line)
  }
}

/** Fills a password field; see enter-text.ts for why not with the keyboard. */
export async function enterPassword(
  session: ProtocolApi,
  backendNodeId: number,
  frameId: FrameId | undefined,
  value: string,
  replace: boolean,
): Promise<void> {
  // The page's own world only for a field in a frame that is not known.
  const field = await ownWorldHandle(session, backendNodeId, frameId).catch(
    () => resolveObjectId(session, backendNodeId),
  )
  const text = asOneLine(value)
  if ((await enterText(session, field, text, { replace })) === 'no focus') {
    throw new Error(
      'the page took the keyboard away from this password field, so the password was not filled completely. Take a new snapshot and look at what is in the way.',
    )
  }
}

/** Line breaks as the browser puts them in a one-line field: spaces, none at the end. */
function asOneLine(value: string): string {
  return value.replace(/[\r\n]+$/, '').replace(/\r\n?|\n/g, ' ')
}

/** A new line as text, with no key press for the page to act on. */
async function insertLineBreak(keys: ProtocolApi): Promise<void> {
  await keys.Input.insertText({ text: '\n' })
}

/**
 * The key for "new line, don't send". Rich-text editors need a key press here:
 * ProseMirror and Quill put a line break inserted as text in the wrong place.
 * The character travels on the keydown, so an editor that handles the key
 * itself does not get a second line break.
 */
async function pressShiftEnter(keys: ProtocolApi): Promise<void> {
  const event = {
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    modifiers: modifierBitmask(['Shift']),
  }
  await keys.Input.dispatchKeyEvent({ type: 'keyDown', ...event, text: '\r' })
  await keys.Input.dispatchKeyEvent({ type: 'keyUp', ...event })
}

/** CodeMirror 6, where Enter is a new line and notebooks run the cell on Shift+Enter. */
async function isCodeEditor(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<boolean> {
  const found = await callOnElement(
    session,
    backendNodeId,
    "function(){return !!(this.closest&&this.closest('.cm-editor'))}",
  ).catch(() => false)
  return found === true
}
