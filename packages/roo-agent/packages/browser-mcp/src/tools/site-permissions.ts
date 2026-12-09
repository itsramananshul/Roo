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
 * They never edit the user's saved site settings.
 *
 * Overrides are browser-wide, but each caller only takes back its own: the
 * overrides are recorded per caller, and `reset` returns just that caller's
 * to "prompt" while another agent still has overrides of its own (the full
 * Browser.resetPermissions only when nobody else does).
 */

/** Overrides set per caller ('' = no identity), as "origin\u0000permission". */
const overridesByCaller = new WeakMap<object, Map<string, Set<string>>>()

function callerOverrides(connection: object): Map<string, Set<string>> {
  let map = overridesByCaller.get(connection)
  if (!map) {
    map = new Map()
    overridesByCaller.set(connection, map)
  }
  return map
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
    "Answer a website permission request (camera, microphone, geolocation, notifications, clipboard-read/write, midi, ...) without the browser's permission bubble. `set` gives an origin grant, deny or prompt (ask normally) for one permission; `reset` clears every override this tool made. Overrides last until the browser connection restarts and do not change the user's saved site settings. Grant camera, microphone, geolocation or clipboard-read only when the user's task needs it on that exact site; prefer deny or leaving it alone otherwise.",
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
    const byCaller = callerOverrides(connection)
    const me = ctx.caller?.id ?? ''
    if (args.action === 'reset') {
      const mine = byCaller.get(me) ?? new Set<string>()
      byCaller.delete(me)
      const othersHold = new Set(
        [...byCaller.values()].flatMap((keys) => [...keys]),
      )
      if (othersHold.size === 0) {
        await browser.resetPermissions()
        return textResult('Cleared all permission overrides.', { reset: true })
      }
      // Another agent's grants stay; only this caller's go back to asking.
      let cleared = 0
      for (const key of mine) {
        if (othersHold.has(key)) continue
        const [origin, name] = key.split('\u0000') as [string, PermissionName]
        await browser.setPermission({
          permission: PERMISSIONS[name],
          setting: 'prompt',
          origin,
        })
        cleared++
      }
      return textResult(
        `Cleared your ${cleared} permission override(s); other agents' overrides are kept.`,
        { reset: true, cleared },
      )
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
    const setting =
      args.setting === 'grant'
        ? 'granted'
        : args.setting === 'deny'
          ? 'denied'
          : 'prompt'
    await browser.setPermission({
      permission: PERMISSIONS[args.permission],
      setting,
      origin,
    })
    const mine = byCaller.get(me) ?? new Set<string>()
    mine.add(`${origin}\u0000${args.permission}`)
    byCaller.set(me, mine)
    return textResult(
      `${args.permission} on ${origin}: ${setting}. Reload the page if it already asked.`,
      { origin, permission: args.permission, setting },
    )
  },
})
