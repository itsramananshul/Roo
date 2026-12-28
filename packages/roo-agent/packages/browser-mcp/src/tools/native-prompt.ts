import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import {
  type AxListing,
  formatAxFailure,
  formatListing,
  parseAxListing,
  runAxScript,
  selectButton,
} from './native-prompt-ax'

/**
 * `native_prompt`: the last-resort reader for browser-owned prompts that no
 * CDP domain exposes (extension install/permission bubbles, "Save
 * password?", print sheets). The browser process is identified by the pid
 * CDP reports (SystemInfo.getProcessInfo, type "browser"), so only this
 * browser's windows are ever read or pressed. macOS only for now.
 */

/** The browser pid behind this CDP connection, or null if unknown. */
export async function browserPid(
  session: BrowserSession,
): Promise<number | null> {
  const protocol = (session as { protocol?: ProtocolApi }).protocol
  if (!protocol?.SystemInfo) return null
  try {
    const { processInfo } = await protocol.SystemInfo.getProcessInfo()
    const browser = processInfo.find((info) => info.type === 'browser')
    return browser && Number.isInteger(browser.id) && browser.id > 0
      ? browser.id
      : null
  } catch {
    return null
  }
}

export const native_prompt = defineTool({
  name: 'native_prompt',
  description:
    'Read or answer browser prompts that are not part of any web page and that snapshot cannot see: the "Add extension?" bubble, extension permission prompts, "Save password?", print and other sheets (macOS only). `list` shows each open prompt with an id, its text and its buttons. `press` clicks one button, matched by exact title within one listed prompt. Use dialog for page alerts/confirms, file_chooser for file pickers, http_auth for sign-in prompts and site_permissions for camera/location requests first. Press an install, add, allow or grant button only when the user asked for that exact thing (that extension, that permission); otherwise prefer Cancel/Not now or ask the user. Never press buttons that save, reveal or export passwords unless the user asked.',
  fullAccessDescription:
    'Read or answer browser prompts that are not part of any web page and that snapshot cannot see: the "Add extension?" bubble, extension permission prompts, "Save password?", print and other sheets (macOS only). `list` shows each open prompt with an id, its text and its buttons. `press` clicks one button, matched by exact title within one listed prompt. Use dialog for page alerts/confirms, file_chooser for file pickers, http_auth for sign-in prompts and site_permissions for camera/location requests first. Press an install, add, allow or grant button when the task needs that exact thing (that extension, that permission); otherwise prefer Cancel/Not now. Never press buttons that save, reveal or export passwords unless the user\'s task calls for that.',
  input: z
    .object({
      action: z.enum(['list', 'press']).default('list'),
      prompt: z
        .string()
        .regex(/^w\d+(s\d+)?$/)
        .optional()
        .describe('For press: prompt id from list, e.g. "w2" or "w1s1".'),
      button: z
        .string()
        .min(1)
        .max(300)
        .optional()
        .describe('For press: the exact button title from list.'),
      promptTitle: z
        .string()
        .max(300)
        .optional()
        .describe(
          'For press: the prompt title list showed, to refuse if the prompt changed.',
        ),
    })
    .strict(),
  annotations: {
    title: 'Browser native prompts',
    readOnlyHint: false,
    destructiveHint: true,
  },
  handler: async (args, ctx) => {
    if (process.platform !== 'darwin') {
      return errorResult(
        'native_prompt is not available on this OS yet (macOS only).',
      )
    }
    if (args.action === 'press' && (!args.prompt || !args.button)) {
      return errorResult('native_prompt press: prompt and button are required.')
    }
    const pid = await browserPid(ctx.session)
    if (!pid) {
      return errorResult(
        'native_prompt: could not identify the browser process over CDP.',
      )
    }

    const listed = await runAxScript(['list', String(pid)], ctx.signal)
    if ('failure' in listed) return errorResult(formatAxFailure(listed.failure))
    const listing = parseAxListing(listed.stdout)
    if ('kind' in listing) return errorResult(formatAxFailure(listing))

    if (args.action === 'list') {
      return textResult(formatListing(listing), {
        prompts: listing.prompts,
      })
    }

    return await press(listing, args, pid, ctx.signal)
  },
})

async function press(
  listing: AxListing,
  args: { prompt?: string; button?: string; promptTitle?: string },
  pid: number,
  signal?: AbortSignal,
) {
  const promptId = args.prompt ?? ''
  const buttonTitle = args.button ?? ''
  const selected = selectButton(
    listing,
    promptId,
    buttonTitle,
    args.promptTitle,
  )
  if (!selected.ok) return errorResult(`native_prompt: ${selected.reason}`)

  const ran = await runAxScript(
    ['press', String(pid), promptId, buttonTitle],
    signal,
  )
  if ('failure' in ran) return errorResult(formatAxFailure(ran.failure))
  let result: { pressed?: boolean; matches?: number; error?: string }
  try {
    result = JSON.parse(ran.stdout.trim())
  } catch {
    return errorResult('native_prompt: unreadable accessibility output.')
  }
  if (!result.pressed) {
    return errorResult(
      result.error === 'no-prompt'
        ? `native_prompt: prompt ${promptId} closed before the press. List again.`
        : `native_prompt: the prompt changed (${result.matches ?? 0} matching buttons); nothing was pressed. List again.`,
    )
  }
  return textResult(
    `Pressed ${JSON.stringify(buttonTitle)} in prompt ${promptId}${selected.prompt.title ? ` (${JSON.stringify(selected.prompt.title)})` : ''}.`,
    { prompt: promptId, button: buttonTitle, pressed: true },
  )
}
