import type { BrowserSession } from '@roo/browser-core/core/session'
import type { MediaFeature } from '@roo/cdp-protocol/domains/emulation'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'

/**
 * Per-page device and environment emulation over CDP Emulation/Network.
 *
 * Overrides belong to this server's CDP session for the tab: they survive
 * navigations in that tab, never touch other tabs or the user's settings, and
 * vanish when the session detaches (browser restart or reconnect), which
 * `status` reports.
 */

/** Network presets (Chrome DevTools throttling profiles, bytes per second). */
export const NETWORK_PRESETS = {
  offline: { offline: true, latency: 0, download: 0, upload: 0 },
  'slow-3g': {
    offline: false,
    latency: 2000,
    download: ((500 * 1000) / 8) * 0.8,
    upload: ((500 * 1000) / 8) * 0.8,
  },
  'fast-3g': {
    offline: false,
    latency: 562.5,
    download: ((1.6 * 1000 * 1000) / 8) * 0.9,
    upload: ((750 * 1000) / 8) * 0.9,
  },
  'fast-4g': {
    offline: false,
    latency: 165,
    download: ((9 * 1000 * 1000) / 8) * 0.9,
    upload: ((1.5 * 1000 * 1000) / 8) * 0.9,
  },
} as const

type NetworkPreset = keyof typeof NETWORK_PRESETS | 'none'

interface DevicePreset {
  width: number
  height: number
  deviceScaleFactor: number
  mobile: boolean
  touch: boolean
  /** Builds the device user agent from the browser's own Chrome major version. */
  userAgent?: (chromeMajor: string) => string
}

export const DEVICE_PRESETS: Record<string, DevicePreset> = {
  'iphone-15': {
    width: 393,
    height: 852,
    deviceScaleFactor: 3,
    mobile: true,
    touch: true,
    userAgent: () =>
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  },
  'pixel-8': {
    width: 412,
    height: 915,
    deviceScaleFactor: 2.625,
    mobile: true,
    touch: true,
    userAgent: (major) =>
      `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`,
  },
  'ipad-air': {
    width: 820,
    height: 1180,
    deviceScaleFactor: 2,
    mobile: true,
    touch: true,
    userAgent: () =>
      'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  },
  'desktop-1080p': {
    width: 1920,
    height: 1080,
    deviceScaleFactor: 1,
    mobile: false,
    touch: false,
  },
}

const DEVICE_NAMES = Object.keys(DEVICE_PRESETS) as [string, ...string[]]

const OVERRIDE_KEYS = [
  'device',
  'geolocation',
  'timezone',
  'locale',
  'media',
  'network',
  'cpu',
  'userAgent',
  'headers',
] as const
type OverrideKey = (typeof OVERRIDE_KEYS)[number]

export interface EmulationOverrides {
  device?: {
    preset?: string
    width: number
    height: number
    deviceScaleFactor: number
    mobile: boolean
    touch: boolean
  }
  geolocation?: { latitude: number; longitude: number; accuracy: number }
  timezone?: string
  locale?: string
  media?: {
    type?: 'screen' | 'print'
    colorScheme?: 'light' | 'dark' | 'no-preference'
    reducedMotion?: 'reduce' | 'no-preference'
    forcedColors?: 'active' | 'none'
  }
  network?: {
    preset: NetworkPreset | 'custom'
    offline: boolean
    latencyMs: number
    downloadBytesPerSec: number
    uploadBytesPerSec: number
    /** Which CDP API applied it (the rule-based API is preferred, the legacy one is the fallback). */
    via?: 'emulateNetworkConditionsByRule' | 'emulateNetworkConditions'
  }
  cpu?: number
  userAgent?: string
  /** Whether the UA came from a device preset (replaced by the next preset) or was set explicitly. */
  userAgentSource?: 'device' | 'explicit'
  headers?: Record<string, string>
}

interface PageEmulationState {
  sessionId: string
  overrides: EmulationOverrides
}

const STATE = new WeakMap<object, Map<number, PageEmulationState>>()

/**
 * Per browser connection (`session.protocol`), not per session object: each
 * tool call gets its own proxy of the session, so state keyed by that proxy
 * was forgotten between calls and `status`/`reset` missed earlier overrides.
 */
function pageStates(browser: BrowserSession): Map<number, PageEmulationState> {
  const key = (browser as { protocol?: object }).protocol ?? browser
  let states = STATE.get(key)
  if (!states) {
    states = new Map()
    STATE.set(key, states)
  }
  return states
}

/** Current overrides for a page, or undefined when none apply to the live session. */
export function currentEmulation(
  browser: BrowserSession,
  page: number,
  sessionId?: string,
): EmulationOverrides | undefined {
  const state = pageStates(browser).get(page)
  if (!state) return undefined
  if (sessionId !== undefined && state.sessionId !== sessionId) return undefined
  return state.overrides
}

/**
 * Clears what is emulated on a page (everything, or only `keys`), for when its
 * tab goes back to the user or the run ends. Returns whether anything was active and what could not be cleared.
 */
export async function clearPageEmulation(
  browser: BrowserSession,
  page: number,
  keys: readonly OverrideKey[] = OVERRIDE_KEYS,
): Promise<{ cleared: boolean; failed: string[] }> {
  if (!pageStates(browser).has(page)) return { cleared: false, failed: [] }
  let live: Awaited<ReturnType<BrowserSession['pages']['getSession']>>
  try {
    live = await browser.pages.getSession(page)
  } catch {
    // The tab is gone, and its overrides with it.
    return { cleared: false, failed: [] }
  }
  const overrides = currentEmulation(browser, page, live.sessionId)
  if (!overrides) return { cleared: false, failed: [] }
  const cleared = keys.some((key) => overrides[key] !== undefined)
  const failed: string[] = []
  // All of them: a `set` that stopped halfway may have left one unrecorded.
  for (const key of keys) {
    try {
      await clearOverride(live.session, key, overrides, () =>
        browserUserAgent(browser, live.session),
      )
    } catch {
      failed.push(key)
    }
  }
  if (failed.length === 0 && keys === OVERRIDE_KEYS) {
    pageStates(browser).delete(page)
  }
  return { cleared, failed }
}

const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

const emulateInput = z
  .object({
    page: z.number().int().describe('Page id from `tabs`.'),
    action: z.enum(['set', 'reset', 'status']).default('set'),
    device: z
      .enum(DEVICE_NAMES)
      .optional()
      .describe('Device preset; sets viewport, scale, mobile, touch and UA.'),
    viewport: z
      .object({
        width: z.number().int().min(200).max(4096),
        height: z.number().int().min(200).max(4096),
        deviceScaleFactor: z.number().min(0.5).max(4).optional(),
        mobile: z.boolean().optional(),
      })
      .strict()
      .optional()
      .describe('Custom viewport in CSS px (overrides the preset size).'),
    touch: z.boolean().optional().describe('Touch emulation on/off.'),
    geolocation: z
      .object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        accuracy: z.number().min(0).max(100_000).optional(),
      })
      .strict()
      .optional(),
    timezone: z
      .string()
      .max(64)
      .optional()
      .describe('IANA timezone, e.g. "Asia/Tokyo".'),
    locale: z
      .string()
      .max(35)
      .optional()
      .describe('BCP 47 locale, e.g. "de-DE"; also sets Accept-Language.'),
    colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
    reducedMotion: z.enum(['reduce', 'no-preference']).optional(),
    forcedColors: z.enum(['active', 'none']).optional(),
    media: z.enum(['screen', 'print']).optional(),
    network: z
      .enum(['none', 'offline', 'slow-3g', 'fast-3g', 'fast-4g'])
      .optional()
      .describe('Network preset; "none" removes throttling.'),
    networkConditions: z
      .object({
        latencyMs: z.number().min(0).max(60_000),
        downloadKbps: z.number().min(1).max(10_000_000),
        uploadKbps: z.number().min(1).max(10_000_000),
      })
      .strict()
      .optional()
      .describe('Custom throttling instead of a preset.'),
    cpuThrottling: z
      .number()
      .min(1)
      .max(20)
      .optional()
      .describe('CPU slowdown factor; 1 = no throttling.'),
    userAgent: z.string().min(1).max(1_000).optional(),
    headers: z
      .record(z.string().max(256), z.string().max(8_192))
      .optional()
      .describe(
        'Extra HTTP headers sent with every request from this tab; {} clears.',
      ),
    only: z
      .array(z.enum(OVERRIDE_KEYS))
      .min(1)
      .optional()
      .describe('For reset: clear only these overrides.'),
  })
  .strict()

type EmulateArgs = z.infer<typeof emulateInput>

export const emulate = defineTool({
  name: 'emulate',
  description:
    "Emulate a device or environment for one tab: device preset (mobile viewport + touch + UA) or custom viewport, geolocation, timezone, locale (also Accept-Language), color scheme / reduced motion / forced colors / print media, network throttling or offline, CPU slowdown, user agent and extra request headers. action=set applies only the fields given (others stay), reset clears all or `only` the listed overrides, status reports what is active. Overrides persist across navigations in that tab until reset, reconnect or the tab goes back to the user (tabs release/handoff), network and CPU limits only until your run ends, and never change the user's settings. A page still asks for geolocation permission; grant it with site_permissions when the task needs it.",
  input: emulateInput,
  annotations: {
    title: 'Emulate device or environment',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const { session, sessionId } = await ctx.session.pages.getSession(args.page)
    const realUserAgent = () => browserUserAgent(ctx.session, session)
    const states = pageStates(ctx.session)
    const previous = states.get(args.page)
    const lost = previous !== undefined && previous.sessionId !== sessionId
    const overrides: EmulationOverrides =
      previous && !lost ? previous.overrides : {}

    if (args.action === 'status') {
      return report(args.page, overrides, [], lost ? [LOST_NOTE] : [])
    }

    if (args.action === 'reset') {
      const keys = args.only ?? OVERRIDE_KEYS
      const cleared: string[] = []
      const failed: string[] = []
      for (const key of keys) {
        try {
          await clearOverride(session, key, overrides, realUserAgent)
          cleared.push(key)
        } catch {
          failed.push(key)
        }
      }
      states.set(args.page, { sessionId, overrides })
      return report(
        args.page,
        overrides,
        cleared.map((k) => `reset ${k}`),
        failed.length > 0 ? [`Could not reset: ${failed.join(', ')}.`] : [],
      )
    }

    const validation = validateSetArgs(args)
    if (validation) return errorResult(`emulate: ${validation}`)

    // Recorded first, so what a failing call did apply can still be cleared.
    states.set(args.page, { sessionId, overrides })
    const applied = await applySet(session, args, overrides, realUserAgent)
    if (applied.length === 0) {
      return errorResult(
        'emulate: nothing to set. Pass device, viewport, touch, geolocation, timezone, locale, colorScheme, reducedMotion, forcedColors, media, network, networkConditions, cpuThrottling, userAgent or headers; or use action=reset/status.',
      )
    }
    const notes: string[] = lost ? [LOST_NOTE] : []
    if (overrides.geolocation) {
      notes.push(
        'Pages still need geolocation permission; grant it with site_permissions for that origin if the page asks.',
      )
    }
    return report(args.page, overrides, applied, notes)
  },
})

/** Applies every override named in `args`, mutating `overrides`; returns what was applied. */
async function applySet(
  session: ProtocolApi,
  args: EmulateArgs,
  overrides: EmulationOverrides,
  realUserAgent: () => Promise<string>,
): Promise<string[]> {
  const applied: string[] = []
  let userAgentChanged =
    args.userAgent !== undefined || args.locale !== undefined
  if (args.userAgent !== undefined) {
    overrides.userAgent = args.userAgent
    overrides.userAgentSource = 'explicit'
  }
  if (args.device || args.viewport || args.touch !== undefined) {
    applied.push(await applyDevice(session, args, overrides))
    if (await applyDeviceUserAgent(args, overrides, realUserAgent)) {
      userAgentChanged = true
    }
  }
  applied.push(...(await applyEnvironment(session, args, overrides)))
  if (userAgentChanged) {
    await applyUserAgent(session, overrides, realUserAgent)
    if (
      args.userAgent !== undefined ||
      overrides.userAgentSource === 'device'
    ) {
      applied.push('user agent')
    }
  }
  applied.push(...(await applyMediaArgs(session, args, overrides)))
  applied.push(
    ...(await applyThrottling(session, args, overrides, realUserAgent)),
  )
  if (args.headers !== undefined) {
    if (Object.keys(args.headers).length > 0) await enableNetwork(session)
    await session.Network.setExtraHTTPHeaders({ headers: args.headers })
    if (Object.keys(args.headers).length === 0) delete overrides.headers
    else overrides.headers = args.headers
    applied.push(`headers ${Object.keys(args.headers).join(', ') || 'cleared'}`)
  }
  return applied
}

async function applyDevice(
  session: ProtocolApi,
  args: EmulateArgs,
  overrides: EmulationOverrides,
): Promise<string> {
  const preset = args.device ? DEVICE_PRESETS[args.device] : undefined
  const base = overrides.device
  const device = {
    ...(args.device && { preset: args.device }),
    width: args.viewport?.width ?? preset?.width ?? base?.width ?? 0,
    height: args.viewport?.height ?? preset?.height ?? base?.height ?? 0,
    deviceScaleFactor:
      args.viewport?.deviceScaleFactor ??
      preset?.deviceScaleFactor ??
      base?.deviceScaleFactor ??
      0,
    mobile: args.viewport?.mobile ?? preset?.mobile ?? base?.mobile ?? false,
    touch: args.touch ?? preset?.touch ?? base?.touch ?? false,
  }
  if (device.width > 0 && device.height > 0) {
    await session.Emulation.setDeviceMetricsOverride({
      width: device.width,
      height: device.height,
      deviceScaleFactor: device.deviceScaleFactor,
      mobile: device.mobile,
    })
  }
  await session.Emulation.setTouchEmulationEnabled({
    enabled: device.touch,
    ...(device.touch && { maxTouchPoints: 5 }),
  })
  overrides.device = device
  return `device ${device.preset ?? 'custom'} ${device.width}x${device.height}@${device.deviceScaleFactor}${device.mobile ? ' mobile' : ''}${device.touch ? ' touch' : ''}`
}

/** A device preset brings its UA unless one was given; a preset without one drops the previous preset's UA. */
async function applyDeviceUserAgent(
  args: EmulateArgs,
  overrides: EmulationOverrides,
  realUserAgent: () => Promise<string>,
): Promise<boolean> {
  const preset = args.device ? DEVICE_PRESETS[args.device] : undefined
  if (!preset || args.userAgent !== undefined) return false
  if (preset.userAgent) {
    overrides.userAgent = preset.userAgent(chromeMajor(await realUserAgent()))
    overrides.userAgentSource = 'device'
    return true
  }
  if (overrides.userAgentSource === 'device') {
    delete overrides.userAgent
    delete overrides.userAgentSource
    return true
  }
  return false
}

async function applyEnvironment(
  session: ProtocolApi,
  args: EmulateArgs,
  overrides: EmulationOverrides,
): Promise<string[]> {
  const applied: string[] = []
  if (args.geolocation) {
    const geo = {
      latitude: args.geolocation.latitude,
      longitude: args.geolocation.longitude,
      accuracy: args.geolocation.accuracy ?? 50,
    }
    await session.Emulation.setGeolocationOverride(geo)
    overrides.geolocation = geo
    applied.push(`geolocation ${geo.latitude},${geo.longitude}`)
  }
  if (args.timezone !== undefined) {
    await session.Emulation.setTimezoneOverride({ timezoneId: args.timezone })
    overrides.timezone = args.timezone
    applied.push(`timezone ${args.timezone}`)
  }
  if (args.locale !== undefined) {
    await session.Emulation.setLocaleOverride({ locale: args.locale })
    overrides.locale = args.locale
    applied.push(`locale ${args.locale}`)
  }
  return applied
}

async function applyMediaArgs(
  session: ProtocolApi,
  args: EmulateArgs,
  overrides: EmulationOverrides,
): Promise<string[]> {
  if (
    !args.colorScheme &&
    !args.reducedMotion &&
    !args.forcedColors &&
    !args.media
  ) {
    return []
  }
  overrides.media = {
    ...overrides.media,
    ...(args.media && { type: args.media }),
    ...(args.colorScheme && { colorScheme: args.colorScheme }),
    ...(args.reducedMotion && { reducedMotion: args.reducedMotion }),
    ...(args.forcedColors && { forcedColors: args.forcedColors }),
  }
  await session.Emulation.setEmulatedMedia(mediaParams(overrides.media))
  return [`media ${JSON.stringify(overrides.media)}`]
}

async function applyThrottling(
  session: ProtocolApi,
  args: EmulateArgs,
  overrides: EmulationOverrides,
  realUserAgent: () => Promise<string>,
): Promise<string[]> {
  const applied: string[] = []
  if (args.network !== undefined || args.networkConditions) {
    const conditions = networkConditionsFor(args)
    if (conditions.preset === 'none') {
      await clearOverride(session, 'network', overrides, realUserAgent)
      applied.push('network unthrottled')
    } else {
      await enableNetwork(session)
      conditions.via = await applyNetwork(session, conditions)
      overrides.network = conditions
      applied.push(`network ${conditions.preset}`)
    }
  }
  if (args.cpuThrottling !== undefined) {
    await session.Emulation.setCPUThrottlingRate({ rate: args.cpuThrottling })
    if (args.cpuThrottling === 1) delete overrides.cpu
    else overrides.cpu = args.cpuThrottling
    applied.push(`cpu x${args.cpuThrottling}`)
  }
  return applied
}

const LOST_NOTE =
  'Earlier overrides for this tab were dropped when its browser session reconnected.'

function report(
  page: number,
  overrides: EmulationOverrides,
  applied: string[],
  notes: string[],
) {
  const active = Object.keys(overrides)
  const lines = [
    ...(applied.length > 0 ? [`Applied: ${applied.join('; ')}`] : []),
    active.length > 0
      ? `Active overrides: ${JSON.stringify(overrides)}`
      : 'No emulation overrides are active.',
    ...notes,
  ]
  return textResult(lines.join('\n'), {
    page,
    overrides,
    applied,
    ...(notes.length > 0 && { notes }),
  })
}

/** Returns an error message for invalid set arguments, or undefined. */
export function validateSetArgs(args: {
  timezone?: string
  locale?: string
  headers?: Record<string, string>
  network?: string
  networkConditions?: unknown
  only?: unknown
  userAgent?: string
}): string | undefined {
  if (args.only) return '`only` applies to action=reset.'
  if (args.network && args.networkConditions) {
    return 'pass network or networkConditions, not both.'
  }
  if (args.timezone !== undefined && args.timezone !== '') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: args.timezone })
    } catch {
      return `unknown timezone "${args.timezone}"; use an IANA name like "Europe/Berlin".`
    }
  }
  if (args.locale !== undefined) {
    try {
      Intl.getCanonicalLocales(args.locale)
    } catch {
      return `invalid locale "${args.locale}"; use a BCP 47 tag like "fr-FR".`
    }
  }
  if (args.userAgent !== undefined && /[\r\n\0]/.test(args.userAgent)) {
    return 'userAgent contains a line break or null character.'
  }
  for (const [name, value] of Object.entries(args.headers ?? {})) {
    if (!headerName.test(name)) return `invalid header name "${name}".`
    if (/[\r\n\0]/.test(value)) {
      return `the value of header ${name} contains a line break or null character.`
    }
  }
  if (Object.keys(args.headers ?? {}).length > 50) {
    return 'at most 50 extra headers.'
  }
  return undefined
}

/** Accept-Language list for a locale: "de-DE" → "de-DE,de" (Chromium adds the q-values). */
export function acceptLanguageFor(locale: string): string {
  const base = locale.split('-')[0]
  return base && base !== locale ? `${locale},${base}` : locale
}

export function mediaParams(media: NonNullable<EmulationOverrides['media']>): {
  media: string
  features: MediaFeature[]
} {
  const features: MediaFeature[] = []
  if (media.colorScheme) {
    features.push({ name: 'prefers-color-scheme', value: media.colorScheme })
  }
  if (media.reducedMotion) {
    features.push({
      name: 'prefers-reduced-motion',
      value: media.reducedMotion,
    })
  }
  if (media.forcedColors) {
    features.push({ name: 'forced-colors', value: media.forcedColors })
  }
  return { media: media.type ?? '', features }
}

export function networkConditionsFor(args: {
  network?: NetworkPreset
  networkConditions?: {
    latencyMs: number
    downloadKbps: number
    uploadKbps: number
  }
}): NonNullable<EmulationOverrides['network']> & {
  preset: NetworkPreset | 'custom'
} {
  if (args.networkConditions) {
    return {
      preset: 'custom',
      offline: false,
      latencyMs: args.networkConditions.latencyMs,
      downloadBytesPerSec: (args.networkConditions.downloadKbps * 1000) / 8,
      uploadBytesPerSec: (args.networkConditions.uploadKbps * 1000) / 8,
    }
  }
  const preset = args.network ?? 'none'
  if (preset === 'none') {
    return {
      preset,
      offline: false,
      latencyMs: 0,
      downloadBytesPerSec: -1,
      uploadBytesPerSec: -1,
    }
  }
  const values = NETWORK_PRESETS[preset]
  return {
    preset,
    offline: values.offline,
    latencyMs: values.latency,
    downloadBytesPerSec: values.download,
    uploadBytesPerSec: values.upload,
  }
}

/**
 * Applies throttling with the rule-based API (Network.emulateNetworkConditionsByRule
 * plus overrideNetworkState, which replaced emulateNetworkConditions), falling
 * back to the legacy command when this browser lacks the new one.
 */
async function applyNetwork(
  session: ProtocolApi,
  conditions: NonNullable<EmulationOverrides['network']>,
): Promise<NonNullable<EmulationOverrides['network']>['via']> {
  const download = conditions.offline ? 0 : conditions.downloadBytesPerSec
  const upload = conditions.offline ? 0 : conditions.uploadBytesPerSec
  try {
    await session.Network.emulateNetworkConditionsByRule({
      offline: conditions.offline,
      matchedNetworkConditions: [
        {
          urlPattern: '',
          latency: conditions.latencyMs,
          downloadThroughput: download,
          uploadThroughput: upload,
          ...(conditions.offline && { offline: true }),
        },
      ],
    })
    await session.Network.overrideNetworkState({
      offline: conditions.offline,
      latency: conditions.latencyMs,
      downloadThroughput: download,
      uploadThroughput: upload,
    })
    return 'emulateNetworkConditionsByRule'
  } catch {
    await session.Network.emulateNetworkConditions({
      offline: conditions.offline,
      latency: conditions.latencyMs,
      downloadThroughput: download,
      uploadThroughput: upload,
    })
    return 'emulateNetworkConditions'
  }
}

/**
 * Throttling and extra headers only apply while the Network domain is enabled
 * on the tab's session. Small buffers: emulate never reads response bodies.
 * (network capture stops without disabling the domain, so these overrides survive it.)
 */
async function enableNetwork(session: ProtocolApi): Promise<void> {
  await session.Network.enable({
    maxTotalBufferSize: 1_000_000,
    maxResourceBufferSize: 250_000,
  })
}

async function clearNetwork(session: ProtocolApi): Promise<void> {
  const failures: unknown[] = []
  await session.Network.emulateNetworkConditionsByRule({
    offline: false,
    matchedNetworkConditions: [],
  }).catch((error) => failures.push(error))
  await session.Network.overrideNetworkState({
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  }).catch((error) => failures.push(error))
  // Also clear the legacy override in case an older call set it.
  await session.Network.emulateNetworkConditions({
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  }).catch((error) => failures.push(error))
  if (failures.length === 3) throw failures[0]
}

async function clearOverride(
  session: ProtocolApi,
  key: OverrideKey,
  overrides: EmulationOverrides,
  realUserAgent: () => Promise<string>,
): Promise<void> {
  switch (key) {
    case 'device':
      await session.Emulation.clearDeviceMetricsOverride()
      await session.Emulation.setTouchEmulationEnabled({ enabled: false })
      if (overrides.userAgentSource === 'device') {
        delete overrides.userAgent
        delete overrides.userAgentSource
        delete overrides.device
        await applyUserAgent(session, overrides, realUserAgent)
      }
      break
    case 'geolocation':
      await session.Emulation.clearGeolocationOverride()
      break
    case 'timezone':
      await session.Emulation.setTimezoneOverride({ timezoneId: '' })
      break
    case 'locale':
      await session.Emulation.setLocaleOverride({})
      break
    case 'media':
      await session.Emulation.setEmulatedMedia({ media: '', features: [] })
      break
    case 'network':
      await clearNetwork(session)
      break
    case 'cpu':
      await session.Emulation.setCPUThrottlingRate({ rate: 1 })
      break
    case 'userAgent':
      break
    case 'headers':
      await session.Network.setExtraHTTPHeaders({ headers: {} })
      break
  }
  delete overrides[key]
  if (key === 'userAgent') delete overrides.userAgentSource
  if (key === 'userAgent' || key === 'locale') {
    await applyUserAgent(session, overrides, realUserAgent)
  }
}

/** UA and Accept-Language share one CDP override; apply what is set, or clear it. */
async function applyUserAgent(
  session: ProtocolApi,
  overrides: EmulationOverrides,
  realUserAgent: () => Promise<string>,
): Promise<void> {
  if (!overrides.userAgent && !overrides.locale) {
    await session.Emulation.setUserAgentOverride({ userAgent: '' })
    return
  }
  await session.Emulation.setUserAgentOverride({
    userAgent: overrides.userAgent ?? (await realUserAgent()),
    ...(overrides.locale && {
      acceptLanguage: acceptLanguageFor(overrides.locale),
    }),
  })
}

/** The browser's own user agent, unaffected by page overrides. */
async function browserUserAgent(
  browser: BrowserSession,
  session: ProtocolApi,
): Promise<string> {
  try {
    const version = await browser.protocol.Browser.getVersion()
    if (version.userAgent) return version.userAgent
  } catch {
    // fall back to the page's view below
  }
  const result = await session.Runtime.evaluate({
    expression: 'navigator.userAgent',
    returnByValue: true,
  })
  return String(result.result?.value ?? '')
}

export function chromeMajor(userAgent: string): string {
  return /Chrome\/(\d+)/.exec(userAgent)?.[1] ?? '0'
}
