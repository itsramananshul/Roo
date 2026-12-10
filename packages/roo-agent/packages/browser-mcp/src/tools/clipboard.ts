import {
  ExclusiveLane,
  ExclusiveLaneBusyError,
} from '@roo/browser-core/core/exclusive-lane'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import {
  defineTool,
  errorResult,
  type ToolContext,
  type ToolResult,
  textResult,
} from './framework'
import { isTabKeptLive } from './tab-guard'
import { wrapUntrusted } from './trust-boundary'

/**
 * Clipboard access through the page: `navigator.clipboard` with a temporary
 * permission grant for the page's origin, focus emulation for background
 * tabs, and `Input.insertText` as the paste fallback when the clipboard is
 * unavailable or the page ignores the paste.
 */

const MAX_TEXT_CHARS = 100_000
const MAX_READ_INLINE_CHARS = 20_000

/**
 * The system clipboard is one per Mac, shared by every agent run and the user.
 * A paste is write-then-press: if another run wrote in between, this run
 * would paste that run's text into its page. Each clipboard call therefore
 * runs alone in this lane (one short operation each); a call that cannot get
 * it within CLIPBOARD_WAIT_MS returns a clear "busy, try again" error.
 */
export const CLIPBOARD_WAIT_MS = 30_000
export const clipboardLane = new ExclusiveLane(
  'The clipboard',
  CLIPBOARD_WAIT_MS,
)

type ClipboardPermission = 'clipboard-read' | 'clipboard-write'
type PermissionState = 'granted' | 'denied' | 'prompt'

const clipboardInput = z
  .object({
    page: z.number().int().describe('Page id from `tabs`.'),
    action: z.enum(['read', 'write', 'paste']),
    text: z
      .string()
      .max(MAX_TEXT_CHARS)
      .optional()
      .describe('Text for write/paste.'),
    ref: z
      .string()
      .max(32)
      .optional()
      .describe(
        "write: copy this element's text/value. paste: focus this element first.",
      ),
  })
  .strict()

type ClipboardArgs = z.infer<typeof clipboardInput>

export const clipboard = defineTool({
  name: 'clipboard',
  description:
    'Read or write the clipboard through a page, or paste into it. read returns the clipboard text (it may hold what the user copied: read only when the task needs it). write puts `text`, or the text/value of `ref`, on the clipboard, replacing what the user had. paste focuses `ref` (or uses the focused element) and pastes `text` (or the current clipboard) with a real paste command, falling back to inserting the text when the page ignores it. Use paste for canvas and rich editors where fill does not work.',
  input: clipboardInput,
  annotations: {
    title: 'Clipboard',
    readOnlyHint: false,
    destructiveHint: true,
  },
  handler: async (args, ctx) => {
    try {
      // Page calls have no deadline by design, so an operation whose page
      // never answers (a blocking dialog) would hold the lane, and every
      // other run's clipboard, forever. Stopping this run now lets it go;
      // the orphaned page call is harmless.
      return await clipboardLane.run(
        () => untilAborted(clipboardOperation(args, ctx), ctx.signal),
        { signal: ctx.signal },
      )
    } catch (error) {
      if (error instanceof ExclusiveLaneBusyError) {
        return errorResult(
          `clipboard: another task is using the clipboard right now; nothing was ${args.action === 'read' ? 'read' : 'changed'}. Try again in a moment.`,
        )
      }
      throw error
    }
  },
})

function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('The operation was aborted.', 'AbortError'),
      )
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort)
    })
  })
}

/** One clipboard read, write or paste; runs inside clipboardLane. */
async function clipboardOperation(
  args: ClipboardArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const { session, sessionId } = await ctx.session.pages.getSession(args.page)
  const origin = ctx.session.pages.getInfo(args.page)?.url ?? 'unknown'
  // A tab the agent keeps live already has focus emulation on; the
  // operation must leave it on, not switch it off afterwards.
  const keptLive = isTabKeptLive(ctx.session, sessionId)

  if (args.action === 'read') {
    const read = await readClipboard(ctx.session, session, keptLive)
    if ('error' in read) return errorResult(`clipboard: ${read.error}`)
    const truncated = read.text.length > MAX_READ_INLINE_CHARS
    const text = truncated
      ? read.text.slice(0, MAX_READ_INLINE_CHARS)
      : read.text
    return textResult(
      [
        wrapUntrusted(text, `clipboard via ${origin}`),
        ...(truncated
          ? [
              `Clipboard text truncated at ${MAX_READ_INLINE_CHARS} of ${read.text.length} chars.`,
            ]
          : []),
      ].join('\n'),
      {
        page: args.page,
        action: 'read',
        length: read.text.length,
        truncated,
        text,
      },
    )
  }

  if (args.action === 'write') {
    if (args.text === undefined && args.ref === undefined) {
      return errorResult('clipboard: write needs text or ref.')
    }
    if (args.text !== undefined && args.ref !== undefined) {
      return errorResult('clipboard: write takes text or ref, not both.')
    }
    const text =
      args.text ?? (await elementText(ctx.session, args.page, args.ref ?? ''))
    const written = await writeClipboard(ctx.session, session, text, keptLive)
    if ('error' in written) return errorResult(`clipboard: ${written.error}`)
    return textResult(
      `Copied ${text.length} chars to the clipboard (${written.method}).`,
      {
        page: args.page,
        action: 'write',
        length: text.length,
        method: written.method,
      },
    )
  }

  if (args.ref !== undefined) await ctx.session.input(args.page).focus(args.ref)
  const before = await focusedContent(session)
  let method: 'paste' | 'insertText' = 'paste'
  let clipboardNote: string | undefined
  if (args.text !== undefined) {
    const written = await writeClipboard(
      ctx.session,
      session,
      args.text,
      keptLive,
    )
    if ('error' in written) {
      clipboardNote = written.error
      method = 'insertText'
    }
  }
  if (method === 'paste') {
    await withPageFocus(session, () => pressPaste(session), keptLive)
  }
  let after = await focusedContent(session)
  if (args.text !== undefined && method === 'paste' && after === before) {
    // The page swallowed the paste (or the clipboard path is blocked):
    // insert the text as typed input instead.
    method = 'insertText'
  }
  if (method === 'insertText' && args.text !== undefined) {
    await session.Input.insertText({ text: args.text })
    after = await focusedContent(session)
  }
  const changed = after !== before
  return textResult(
    [
      changed
        ? `Pasted into the focused element via ${method}.`
        : `Sent ${method}; the focused element's text did not change (a canvas or custom editor may handle paste itself; check with snapshot or screenshot).`,
      ...(clipboardNote ? [`Clipboard unavailable: ${clipboardNote}`] : []),
    ].join('\n'),
    { page: args.page, action: 'paste', method, changed },
  )
}

/** Reads clipboard text with a temporary clipboard-read grant for the page's origin. */
export async function readClipboard(
  browser: BrowserSession,
  session: ProtocolApi,
  keptLive = false,
): Promise<{ text: string } | { error: string }> {
  if (!(await hasAsyncClipboard(session))) {
    return {
      error:
        'this page cannot read the clipboard (not a secure context). Open an https or localhost page and retry.',
    }
  }
  return withPermission(browser, session, 'clipboard-read', () =>
    withPageFocus(
      session,
      async () => {
        const result = await session.Runtime.evaluate({
          expression: 'navigator.clipboard.readText()',
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        })
        if (result.exceptionDetails) {
          return { error: exceptionText(result.exceptionDetails) }
        }
        return { text: String(result.result?.value ?? '') }
      },
      keptLive,
    ),
  )
}

/** Writes clipboard text via navigator.clipboard, or execCommand('copy') on insecure pages. */
export async function writeClipboard(
  browser: BrowserSession,
  session: ProtocolApi,
  text: string,
  keptLive = false,
): Promise<{ method: 'clipboard-api' | 'exec-command' } | { error: string }> {
  return withPageFocus(
    session,
    async () => {
      if (await hasAsyncClipboard(session)) {
        const result = await withPermission(
          browser,
          session,
          'clipboard-write',
          () =>
            session.Runtime.evaluate({
              expression: `navigator.clipboard.writeText(${JSON.stringify(text)}).then(() => true)`,
              awaitPromise: true,
              returnByValue: true,
              userGesture: true,
            }),
        )
        if (!result.exceptionDetails)
          return { method: 'clipboard-api' as const }
      }
      const fallback = await session.Runtime.evaluate({
        expression: `(${EXEC_COPY})(${JSON.stringify(text)})`,
        returnByValue: true,
        userGesture: true,
      })
      if (fallback.result?.value === true)
        return { method: 'exec-command' as const }
      return {
        error: fallback.exceptionDetails
          ? exceptionText(fallback.exceptionDetails)
          : 'the page refused the copy.',
      }
    },
    keptLive,
  )
}

const EXEC_COPY = `function(t){
  var ta=document.createElement('textarea');ta.value=t;ta.setAttribute('readonly','');
  ta.style.cssText='position:fixed;left:-9999px;top:0;opacity:0;';
  var active=document.activeElement;var sel=document.getSelection();
  var range=sel&&sel.rangeCount?sel.getRangeAt(0):null;
  document.documentElement.appendChild(ta);ta.select();
  var ok=false;try{ok=document.execCommand('copy');}catch(e){ok=false;}
  ta.remove();
  if(range){sel.removeAllRanges();sel.addRange(range);}
  if(active&&typeof active.focus==='function')active.focus();
  return ok;
}`

/**
 * Grants a clipboard permission to the page's origin for one operation, then
 * puts back the state the page reported before (DevTools overrides cannot be
 * removed one at a time without clearing other tools' overrides).
 */
async function withPermission<T>(
  browser: BrowserSession,
  session: ProtocolApi,
  name: ClipboardPermission,
  run: () => Promise<T>,
): Promise<T> {
  const origin = await pageOrigin(session)
  const browserApi = (browser as { protocol?: ProtocolApi }).protocol?.Browser
  if (!origin || !browserApi) return run()
  const prior = await permissionState(session, name)
  if (prior === 'granted') return run()
  try {
    await browserApi.setPermission({
      permission: { name },
      setting: 'granted',
      origin,
    })
  } catch {
    return run()
  }
  try {
    return await run()
  } finally {
    await browserApi
      .setPermission({
        permission: { name },
        setting: prior ?? 'prompt',
        origin,
      })
      .catch(() => {})
  }
}

/**
 * navigator.clipboard and paste need a focused document; background and
 * headless tabs are not, so focus is emulated for the operation only. A tab
 * kept live (tab-guard keepTabLive) has emulation on already; CDP cannot
 * report that state, so the caller passes it and it is left as it was.
 */
async function withPageFocus<T>(
  session: ProtocolApi,
  run: () => Promise<T>,
  keptLive: boolean,
): Promise<T> {
  const focused = await evaluateValue(session, 'document.hasFocus()').catch(
    () => true,
  )
  if (focused === true) return run()
  await session.Emulation.setFocusEmulationEnabled({ enabled: true })
  try {
    return await run()
  } finally {
    if (!keptLive) {
      await session.Emulation.setFocusEmulationEnabled({
        enabled: false,
      }).catch(() => {})
    }
  }
}

async function pressPaste(session: ProtocolApi): Promise<void> {
  // macOS needs the editing command spelled out; elsewhere Ctrl+V triggers it too.
  const modifiers = process.platform === 'darwin' ? 4 : 2
  const key = {
    key: 'v',
    code: 'KeyV',
    windowsVirtualKeyCode: 86,
    nativeVirtualKeyCode: 86,
    modifiers,
  }
  await session.Input.dispatchKeyEvent({
    type: 'rawKeyDown',
    ...key,
    commands: ['paste'],
  })
  await session.Input.dispatchKeyEvent({ type: 'keyUp', ...key })
}

async function hasAsyncClipboard(session: ProtocolApi): Promise<boolean> {
  return (
    (await evaluateValue(
      session,
      'window.isSecureContext && !!(navigator.clipboard && navigator.clipboard.readText)',
    ).catch(() => false)) === true
  )
}

async function pageOrigin(session: ProtocolApi): Promise<string | undefined> {
  const origin = await evaluateValue(session, 'location.origin').catch(
    () => undefined,
  )
  return typeof origin === 'string' && /^https?:\/\//.test(origin)
    ? origin
    : undefined
}

async function permissionState(
  session: ProtocolApi,
  name: ClipboardPermission,
): Promise<PermissionState | undefined> {
  const result = await session.Runtime.evaluate({
    expression: `navigator.permissions.query({name:${JSON.stringify(name)}}).then(function(s){return s.state},function(){return null})`,
    awaitPromise: true,
    returnByValue: true,
  })
  const state = result.result?.value
  return state === 'granted' || state === 'denied' || state === 'prompt'
    ? state
    : undefined
}

/** Text of the focused editable element, to tell whether a paste landed. */
async function focusedContent(session: ProtocolApi): Promise<string> {
  const value = await evaluateValue(
    session,
    `(function(){var a=document.activeElement;while(a&&a.shadowRoot&&a.shadowRoot.activeElement)a=a.shadowRoot.activeElement;
      if(!a)return '';if('value' in a&&typeof a.value==='string')return a.value;
      return a.isContentEditable?a.innerText:'';})()`,
  ).catch(() => '')
  return typeof value === 'string' ? value : ''
}

async function elementText(
  browser: BrowserSession,
  page: number,
  ref: string,
): Promise<string> {
  const { session, backendNodeId } = await browser.observe(page).resolveRef(ref)
  const resolved = await session.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  if (!objectId) throw new Error(`Element ${ref} is gone; take a new snapshot.`)
  try {
    const result = await session.Runtime.callFunctionOn({
      functionDeclaration:
        "function(){if('value' in this&&typeof this.value==='string')return this.value;return (this.innerText||this.textContent||'').trim();}",
      objectId,
      returnByValue: true,
    })
    const text = String(result.result?.value ?? '')
    if (text.length > MAX_TEXT_CHARS) {
      throw new Error(
        `Element text is ${text.length} chars; the clipboard limit is ${MAX_TEXT_CHARS}.`,
      )
    }
    return text
  } finally {
    await session.Runtime.releaseObject({ objectId }).catch(() => {})
  }
}

async function evaluateValue(
  session: ProtocolApi,
  expression: string,
): Promise<unknown> {
  const result = await session.Runtime.evaluate({
    expression,
    returnByValue: true,
  })
  if (result.exceptionDetails)
    throw new Error(exceptionText(result.exceptionDetails))
  return result.result?.value
}

function exceptionText(details: {
  text: string
  exception?: { description?: string }
}): string {
  return details.exception?.description ?? details.text
}
