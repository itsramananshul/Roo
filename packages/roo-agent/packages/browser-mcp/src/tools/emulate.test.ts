import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  acceptLanguageFor,
  chromeMajor,
  emulate,
  mediaParams,
  networkConditionsFor,
  validateSetArgs,
} from './emulate'
import { executeTool } from './framework'
import { endPageWork } from './run-end'
import { tabs } from './tabs'

type Call = [string, unknown]

function fakeBrowser(
  options: {
    byRuleFails?: boolean
    localeFails?: boolean
    refuseUserAgent?: RegExp
  } = {},
) {
  const calls: Call[] = []
  let sessionId = 'session-1'
  const record =
    (name: string, fail = false) =>
    async (params?: unknown) => {
      calls.push([name, params])
      if (fail) throw new Error(`'${name}' wasn't found`)
      return {}
    }
  const session = {
    Emulation: {
      setDeviceMetricsOverride: record('Emulation.setDeviceMetricsOverride'),
      clearDeviceMetricsOverride: record(
        'Emulation.clearDeviceMetricsOverride',
      ),
      setTouchEmulationEnabled: record('Emulation.setTouchEmulationEnabled'),
      setGeolocationOverride: record('Emulation.setGeolocationOverride'),
      clearGeolocationOverride: record('Emulation.clearGeolocationOverride'),
      setTimezoneOverride: record('Emulation.setTimezoneOverride'),
      setLocaleOverride: record(
        'Emulation.setLocaleOverride',
        options.localeFails,
      ),
      setEmulatedMedia: record('Emulation.setEmulatedMedia'),
      setCPUThrottlingRate: record('Emulation.setCPUThrottlingRate'),
      setUserAgentOverride: async (params?: { userAgent?: string }) => {
        calls.push(['Emulation.setUserAgentOverride', params])
        if (options.refuseUserAgent?.test(String(params?.userAgent ?? ''))) {
          throw new Error('Invalid characters found in userAgent')
        }
        return {}
      },
    },
    Network: {
      emulateNetworkConditionsByRule: record(
        'Network.emulateNetworkConditionsByRule',
        options.byRuleFails,
      ),
      overrideNetworkState: record(
        'Network.overrideNetworkState',
        options.byRuleFails,
      ),
      emulateNetworkConditions: record('Network.emulateNetworkConditions'),
      setExtraHTTPHeaders: record('Network.setExtraHTTPHeaders'),
      enable: record('Network.enable'),
    },
    Runtime: {
      evaluate: async () => ({ result: { value: 'page UA' } }),
    },
  }
  const browser = {
    pages: {
      getSession: async () => ({ session, sessionId }),
      getInfo: () => ({ pageId: 1, tabId: 101, url: 'https://example.test' }),
    },
    protocol: {
      Browser: {
        getVersion: async () => ({
          userAgent:
            'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/155.0.8318.26 Safari/537.36',
        }),
      },
    },
  } as unknown as BrowserSession
  return {
    browser,
    calls,
    reattach: () => {
      sessionId = 'session-2'
    },
  }
}

const names = (calls: Call[]) => calls.map(([name]) => name)

describe('emulate helpers', () => {
  it('builds media params with only the requested features', () => {
    expect(
      mediaParams({ colorScheme: 'dark', reducedMotion: 'reduce' }),
    ).toEqual({
      media: '',
      features: [
        { name: 'prefers-color-scheme', value: 'dark' },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ],
    })
  })

  it('converts network presets and custom kbps', () => {
    expect(networkConditionsFor({ network: 'offline' }).offline).toBe(true)
    expect(
      networkConditionsFor({
        networkConditions: {
          latencyMs: 100,
          downloadKbps: 800,
          uploadKbps: 80,
        },
      }),
    ).toMatchObject({
      preset: 'custom',
      downloadBytesPerSec: 100_000,
      uploadBytesPerSec: 10_000,
    })
    expect(networkConditionsFor({ network: 'none' }).downloadBytesPerSec).toBe(
      -1,
    )
  })

  it('validates timezone, locale and headers', () => {
    expect(validateSetArgs({ timezone: 'Asia/Tokyo' })).toBeUndefined()
    expect(validateSetArgs({ timezone: 'Mars/Base' })).toContain('timezone')
    expect(validateSetArgs({ locale: 'de-DE' })).toBeUndefined()
    expect(validateSetArgs({ locale: 'not a locale!' })).toContain('locale')
    expect(validateSetArgs({ headers: { 'bad header': 'x' } })).toContain(
      'header',
    )
    expect(validateSetArgs({ only: ['cpu'] })).toContain('reset')
  })

  it('derives Accept-Language and the Chrome major', () => {
    expect(acceptLanguageFor('de-DE')).toBe('de-DE,de')
    expect(acceptLanguageFor('fr')).toBe('fr')
    expect(chromeMajor('Mozilla/5.0 Chrome/155.0.1 Safari')).toBe('155')
  })
})

describe('emulate tool', () => {
  it('applies a device preset with touch and a matching user agent', async () => {
    const { browser, calls } = fakeBrowser()
    const result = await executeTool(
      emulate,
      { page: 1, device: 'pixel-8' },
      { session: browser },
    )
    expect(result.isError).toBeFalsy()
    expect(calls).toContainEqual([
      'Emulation.setDeviceMetricsOverride',
      { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true },
    ])
    expect(calls).toContainEqual([
      'Emulation.setTouchEmulationEnabled',
      { enabled: true, maxTouchPoints: 5 },
    ])
    const ua = calls.find(
      ([name]) => name === 'Emulation.setUserAgentOverride',
    )?.[1] as { userAgent: string } | undefined
    expect(ua?.userAgent).toContain(
      'Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Mobile',
    )
    expect(result.structuredContent).toMatchObject({
      overrides: { device: { preset: 'pixel-8', touch: true } },
    })
  })

  it('applies environment overrides and reports them', async () => {
    const { browser, calls } = fakeBrowser()
    const result = await executeTool(
      emulate,
      {
        page: 1,
        geolocation: { latitude: 52.52, longitude: 13.4 },
        timezone: 'Europe/Berlin',
        locale: 'de-DE',
        colorScheme: 'dark',
        network: 'slow-3g',
        cpuThrottling: 4,
        headers: { 'X-Test': '1' },
      },
      { session: browser },
    )
    expect(result.isError).toBeFalsy()
    expect(names(calls)).toEqual([
      'Emulation.setGeolocationOverride',
      'Emulation.setTimezoneOverride',
      'Emulation.setLocaleOverride',
      'Emulation.setUserAgentOverride',
      'Emulation.setEmulatedMedia',
      'Network.enable',
      'Network.emulateNetworkConditionsByRule',
      'Network.overrideNetworkState',
      'Emulation.setCPUThrottlingRate',
      'Network.enable',
      'Network.setExtraHTTPHeaders',
    ])
    expect(calls[3]?.[1]).toMatchObject({ acceptLanguage: 'de-DE,de' })
    expect(result.structuredContent).toMatchObject({
      overrides: {
        geolocation: { latitude: 52.52, longitude: 13.4, accuracy: 50 },
        timezone: 'Europe/Berlin',
        locale: 'de-DE',
        media: { colorScheme: 'dark' },
        network: { preset: 'slow-3g', via: 'emulateNetworkConditionsByRule' },
        cpu: 4,
        headers: { 'X-Test': '1' },
      },
    })
    expect((result.content[0] as { text: string }).text).toContain(
      'site_permissions',
    )

    const status = await executeTool(
      emulate,
      { page: 1, action: 'status' },
      { session: browser },
    )
    expect(status.structuredContent).toMatchObject({
      overrides: { timezone: 'Europe/Berlin' },
    })
  })

  it('falls back to the legacy network API', async () => {
    const { browser, calls } = fakeBrowser({ byRuleFails: true })
    const result = await executeTool(
      emulate,
      { page: 1, network: 'offline' },
      { session: browser },
    )
    expect(result.structuredContent).toMatchObject({
      overrides: {
        network: { via: 'emulateNetworkConditions', offline: true },
      },
    })
    expect(names(calls)).toContain('Network.emulateNetworkConditions')
  })

  it('brings a page back online when the run ends, and keeps its size', async () => {
    const { browser, calls } = fakeBrowser()
    await executeTool(
      emulate,
      { page: 1, network: 'offline', viewport: { width: 400, height: 800 } },
      { session: browser },
    )
    calls.length = 0
    await endPageWork(browser, 1)
    expect(names(calls)).toContain('Network.emulateNetworkConditionsByRule')
    const status = await executeTool(
      emulate,
      { page: 1, action: 'status' },
      { session: browser },
    )
    const { overrides } = status.structuredContent as {
      overrides: Record<string, unknown>
    }
    expect(Object.keys(overrides)).toEqual(['device'])
  })

  it('resets selected or all overrides', async () => {
    const { browser, calls } = fakeBrowser()
    await executeTool(
      emulate,
      { page: 1, timezone: 'Asia/Tokyo', cpuThrottling: 2 },
      { session: browser },
    )
    calls.length = 0
    const partial = await executeTool(
      emulate,
      { page: 1, action: 'reset', only: ['cpu'] },
      { session: browser },
    )
    expect(names(calls)).toEqual(['Emulation.setCPUThrottlingRate'])
    expect(partial.structuredContent).toMatchObject({
      overrides: { timezone: 'Asia/Tokyo' },
    })
    calls.length = 0
    const full = await executeTool(
      emulate,
      { page: 1, action: 'reset' },
      { session: browser },
    )
    expect(names(calls)).toContain('Emulation.clearDeviceMetricsOverride')
    expect(calls).toContainEqual([
      'Emulation.setTimezoneOverride',
      { timezoneId: '' },
    ])
    expect(calls).toContainEqual([
      'Emulation.setUserAgentOverride',
      { userAgent: '' },
    ])
    expect(full.structuredContent).toMatchObject({ overrides: {} })
  })

  it('remembers overrides across tool calls that get a new session wrapper', async () => {
    // The server hands each tool call its own proxy of the same connection.
    const { browser } = fakeBrowser()
    await executeTool(
      emulate,
      { page: 1, timezone: 'Asia/Tokyo', cpuThrottling: 2 },
      { session: { ...browser } as typeof browser },
    )
    const later = await executeTool(
      emulate,
      { page: 1, action: 'reset', only: ['cpu'] },
      { session: { ...browser } as typeof browser },
    )
    expect(later.structuredContent).toMatchObject({
      overrides: { timezone: 'Asia/Tokyo' },
    })
  })

  it('gives a tab back to the user without its emulation', async () => {
    for (const action of ['handoff', 'release']) {
      const { browser, calls } = fakeBrowser()
      const caller = { id: 'conversation:x', label: 'x', grantedTabIds: [101] }
      const ctx = { session: browser, caller }
      await executeTool(
        emulate,
        {
          page: 1,
          device: 'pixel-8',
          timezone: 'Asia/Tokyo',
          locale: 'de-DE',
          network: 'offline',
          cpuThrottling: 6,
          headers: { 'X-Test': 'staging' },
        },
        ctx,
      )
      calls.length = 0
      const back = await executeTool(tabs, { action, page: 1 }, ctx)
      expect(back.isError).toBeFalsy()
      expect(JSON.stringify(back.content)).toContain('emulation was reset')
      expect(names(calls)).toContain('Emulation.clearDeviceMetricsOverride')
      expect(calls).toContainEqual([
        'Emulation.setTimezoneOverride',
        { timezoneId: '' },
      ])
      expect(calls).toContainEqual(['Emulation.setLocaleOverride', {}])
      expect(calls).toContainEqual([
        'Emulation.setCPUThrottlingRate',
        { rate: 1 },
      ])
      expect(calls).toContainEqual([
        'Network.setExtraHTTPHeaders',
        { headers: {} },
      ])
      expect(calls).toContainEqual([
        'Network.overrideNetworkState',
        {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        },
      ])
      expect(
        calls.filter(([n]) => n === 'Emulation.setUserAgentOverride').at(-1),
      ).toEqual(['Emulation.setUserAgentOverride', { userAgent: '' }])
      const status = await executeTool(
        emulate,
        { page: 1, action: 'status' },
        {
          session: browser,
        },
      )
      expect(status.structuredContent).toMatchObject({ overrides: {} })
    }
  })

  it('keeps reset working after a refused user agent', async () => {
    const { browser, calls } = fakeBrowser({ refuseUserAgent: /\n/ })
    await executeTool(
      emulate,
      { page: 1, device: 'pixel-8' },
      { session: browser },
    )
    const refused = await executeTool(
      emulate,
      { page: 1, userAgent: 'MyAgent/1.0\n' },
      { session: browser },
    )
    expect(refused.isError).toBe(true)
    const reset = await executeTool(
      emulate,
      { page: 1, action: 'reset' },
      { session: browser },
    )
    expect(reset.isError).toBeFalsy()
    expect(reset.structuredContent).toMatchObject({ overrides: {} })
    expect(calls).toContainEqual([
      'Emulation.setUserAgentOverride',
      { userAgent: '' },
    ])
    const locale = await executeTool(
      emulate,
      { page: 1, locale: 'de-DE' },
      { session: browser },
    )
    expect(locale.isError).toBeFalsy()
  })

  it('drops the device user agent when only the device is reset', async () => {
    const { browser, calls } = fakeBrowser()
    await executeTool(
      emulate,
      { page: 1, device: 'iphone-15' },
      { session: browser },
    )
    calls.length = 0
    const reset = await executeTool(
      emulate,
      { page: 1, action: 'reset', only: ['device'] },
      { session: browser },
    )
    expect(reset.isError).toBeFalsy()
    expect(reset.structuredContent).toMatchObject({ overrides: {} })
    expect(names(calls)).toContain('Emulation.clearDeviceMetricsOverride')
    expect(calls).toContainEqual([
      'Emulation.setUserAgentOverride',
      { userAgent: '' },
    ])
  })

  it('gives a tab back clean after a set that failed halfway', async () => {
    const { browser, calls } = fakeBrowser({ localeFails: true })
    const caller = { id: 'conversation:x', label: 'x', grantedTabIds: [101] }
    const ctx = { session: browser, caller }
    const set = await executeTool(
      emulate,
      { page: 1, device: 'pixel-8', locale: 'de-DE' },
      ctx,
    )
    expect(set.isError).toBe(true)
    await executeTool(tabs, { action: 'handoff', page: 1 }, ctx)
    expect(names(calls)).toContain('Emulation.clearDeviceMetricsOverride')
  })

  it('reports overrides lost after the session reattached', async () => {
    const { browser, reattach } = fakeBrowser()
    await executeTool(
      emulate,
      { page: 1, timezone: 'Asia/Tokyo' },
      { session: browser },
    )
    reattach()
    const status = await executeTool(
      emulate,
      { page: 1, action: 'status' },
      { session: browser },
    )
    expect(status.structuredContent).toMatchObject({ overrides: {} })
    expect((status.content[0] as { text: string }).text).toContain('dropped')
  })

  it('rejects an empty set and invalid values', async () => {
    const { browser } = fakeBrowser()
    expect(
      (await executeTool(emulate, { page: 1 }, { session: browser })).isError,
    ).toBe(true)
    expect(
      (
        await executeTool(
          emulate,
          { page: 1, timezone: 'Nowhere/Land' },
          { session: browser },
        )
      ).isError,
    ).toBe(true)
  })
})
