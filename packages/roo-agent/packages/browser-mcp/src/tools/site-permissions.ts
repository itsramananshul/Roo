import type { BrowserSession } from '@roo/browser-core/core/session'
import type { PermissionDescriptor } from '@roo/cdp-protocol/domains/browser'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'

/**
 * `site_permissions`: answers a site's permission request (camera, location,
 * notifications...) ahead of time with Browser.setPermission, so the page
 * never shows the browser's permission bubble the agent cannot click.
 *
 * These are DevTools overrides: Chromium keeps them per browser context while
 * this CDP connection lives and drops them when it closes (or on `reset`).
 * Roo resets a conversation's own when its run ends, and an outside client's
 * when it is gone (clearSitePermissions).
 * They never edit the user's saved site settings.
 *
 * Overrides are browser-wide, but each caller only takes back its own. CDP can
 * only clear all of them at once, and setting one to "prompt" is itself an
 * override: it hides the user's saved choice and answers the page without
 * asking. So the tool remembers who set what, clears everything and sets the
 * other callers' overrides again.
 */

interface PermissionOverride {
  /** '' = no identity. */
  caller: string
  /** The handle of a client that did not name itself yet (TabCaller.newHandle). */
  handle?: string
  origin: string
  name: PermissionName
  setting: 'granted' | 'denied'
}

interface PermissionOverrides {
  /** In the order they were set: for one site and permission the last wins. */
  list: PermissionOverride[]
  /** The browser drops its overrides on a reconnect, so `list` ends with it. */
  epoch: number
  /** Calls of parallel agents run one after another. */
  queue: Promise<unknown>
}

const overridesByConnection = new WeakMap<object, PermissionOverrides>()

function connectionOverrides(connection: object): PermissionOverrides {
  let overrides = overridesByConnection.get(connection)
  if (!overrides) {
    overrides = { list: [], epoch: 0, queue: Promise.resolve() }
    overridesByConnection.set(connection, overrides)
  }
  return overrides
}

function inTurn<T>(
  session: BrowserSession,
  overrides: PermissionOverrides,
  run: () => Promise<T>,
): Promise<T> {
  const result = overrides.queue.then(() => {
    const epoch = session.connectionEpoch?.() ?? 0
    if (epoch !== overrides.epoch) {
      overrides.list = []
      overrides.epoch = epoch
    }
    return run()
  })
  overrides.queue = result.catch(() => {})
  return result
}

/** Clears every override in the browser, then sets the `kept` ones again. */
async function replaceOverrides(
  browser: ProtocolApi['Browser'],
  overrides: PermissionOverrides,
  kept: PermissionOverride[],
): Promise<void> {
  // Sent together, so the kept ones are missing for as short as possible.
  await Promise.all([
    browser.resetPermissions(),
    ...kept.map(({ origin, name, setting }) =>
      browser.setPermission({ permission: PERMISSIONS[name], setting, origin }),
    ),
  ])
  overrides.list = kept
}

/** What the call that handed out `handle` set is now this named client's. */
export function adoptSitePermissions(
  session: BrowserSession,
  handle: string,
  callerId: string,
): void {
  const connection = (session as { protocol?: ProtocolApi }).protocol
  const overrides = connection && overridesByConnection.get(connection)
  for (const override of overrides?.list ?? []) {
    if (override.handle !== handle) continue
    override.caller = callerId
    delete override.handle
  }
}

/**
 * Takes back what `callerId` set, once its run is over: a grant must not
 * outlive the task it was for, nor beat the user's own setting after it.
 */
export async function clearSitePermissions(
  session: BrowserSession,
  callerId: string,
): Promise<void> {
  const connection = (session as { protocol?: ProtocolApi }).protocol
  const overrides = connection && overridesByConnection.get(connection)
  if (!connection || !overrides) return
  // In turn: a `set` still on its way when the user pressed Stop comes first.
  await inTurn(session, overrides, async () => {
    const kept = overrides.list.filter((o) => o.caller !== callerId)
    if (kept.length === overrides.list.length) return
    await replaceOverrides(connection.Browser, overrides, kept)
  })
}

/** Model-facing names mapped to W3C PermissionDescriptor names. */
const PERMISSIONS = {
  camera: { name: 'camera' },
  microphone: { name: 'microphone' },
  geolocation: { name: 'geolocation' },
  notifications: { name: 'notifications' },
  'clipboard-read': { name: 'clipboard-read' },
  'clipboard-write': { name: 'clipboard-write' },
  midi: { name: 'midi' },
  'midi-sysex': { name: 'midi', sysex: true },
  'background-sync': { name: 'background-sync' },
  'persistent-storage': { name: 'persistent-storage' },
  'screen-wake-lock': { name: 'screen-wake-lock' },
  'idle-detection': { name: 'idle-detection' },
  'local-fonts': { name: 'local-fonts' },
  'storage-access': { name: 'storage-access' },
  'window-management': { name: 'window-management' },
  'payment-handler': { name: 'payment-handler' },
} as const satisfies Record<string, PermissionDescriptor>

type PermissionName = keyof typeof PERMISSIONS
const PERMISSION_NAMES = Object.keys(PERMISSIONS) as [
  PermissionName,
  ...PermissionName[],
]

/** Only http(s) origins: permission overrides are keyed by web origin. */
export function normalizePermissionOrigin(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return url.origin
  } catch {
    return null
  }
}

export const site_permissions = defineTool({
  name: 'site_permissions',
  description:
    "Answer a website permission request (camera, microphone, geolocation, notifications, clipboard-read/write, midi, ...) without the browser's permission bubble. `set` gives an origin grant or deny for one permission, or prompt to take your override back (the user's own setting applies, or the site asks normally); `reset` clears every override you made. Overrides end with your run and do not change the user's saved site settings. Grant camera, microphone, geolocation or clipboard-read only when the user's task needs it on that exact site; prefer deny or leaving it alone otherwise.",
  input: z
    .object({
      action: z.enum(['set', 'reset']),
      origin: z
        .string()
        .max(2_000)
        .optional()
        .describe(
          'Site origin or URL for set, e.g. "https://meet.example.com".',
        ),
      permission: z.enum(PERMISSION_NAMES).optional(),
      setting: z.enum(['grant', 'deny', 'prompt']).optional(),
    })
    .strict(),
  annotations: {
    title: 'Site permissions',
    readOnlyHint: false,
    destructiveHint: true,
  },
  handler: async (args, ctx) => {
    const browser = (ctx.session as { protocol?: ProtocolApi }).protocol
      ?.Browser
    if (!browser) {
      return errorResult(
        'site_permissions: the browser connection is unavailable.',
      )
    }
    const connection = (ctx.session as { protocol?: object }).protocol ?? {}
    const overrides = connectionOverrides(connection)
    const me = ctx.caller?.id ?? ''
    if (args.action === 'reset') {
      return inTurn(ctx.session, overrides, async () => {
        const kept = overrides.list.filter((o) => o.caller !== me)
        const cleared = overrides.list.length - kept.length
        if (kept.length === 0) {
          await replaceOverrides(browser, overrides, [])
          return textResult('Cleared all permission overrides.', {
            reset: true,
          })
        }
        if (cleared > 0) await replaceOverrides(browser, overrides, kept)
        return textResult(
          `Cleared your ${cleared} permission override(s); other agents' overrides are kept.`,
          { reset: true, cleared },
        )
      })
    }

    if (!args.origin || !args.permission || !args.setting) {
      return errorResult(
        'site_permissions set: origin, permission and setting are required.',
      )
    }
    const origin = normalizePermissionOrigin(args.origin)
    if (!origin) {
      return errorResult(
        'site_permissions: origin must be an http(s) URL or origin.',
      )
    }
    const name = args.permission
    const choice = args.setting
    return inTurn(ctx.session, overrides, async () => {
      const same = (o: PermissionOverride) =>
        o.origin === origin && o.name === name
      const others = overrides.list.filter((o) => !(o.caller === me && same(o)))
      if (choice === 'prompt') {
        if (others.length < overrides.list.length) {
          await replaceOverrides(browser, overrides, others)
        }
        const held = others.findLast(same)
        return textResult(
          held
            ? `${name} on ${origin}: your override is cleared, but another agent's still applies (${held.setting}).`
            : `${name} on ${origin}: no override; the user's own setting applies, or the site asks. Reload the page if it already asked.`,
          { origin, permission: name, setting: held?.setting ?? 'prompt' },
        )
      }
      const setting = choice === 'grant' ? 'granted' : 'denied'
      await browser.setPermission({
        permission: PERMISSIONS[name],
        setting,
        origin,
      })
      const handle = ctx.caller?.newHandle
      overrides.list = [
        // Clients that did not name themselves are only told apart by handle.
        ...overrides.list.filter(
          (o) => !(o.caller === me && o.handle === handle && same(o)),
        ),
        { caller: me, ...(handle && { handle }), origin, name, setting },
      ]
      return textResult(
        `${name} on ${origin}: ${setting}. Reload the page if it already asked.`,
        { origin, permission: name, setting },
      )
    })
  },
})
