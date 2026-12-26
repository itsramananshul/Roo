import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FillOptions } from '@roo/browser-core/core/input/input'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { isHiddenValue } from '@roo/browser-core/core/snapshot/hidden-values'
import { executeTool } from '@roo/browser-mcp/tools/framework'
import { createMultiAgentBrowser } from '@roo/browser-mcp/tools/multi-agent-browser.test-support'
import { tabs } from '@roo/browser-mcp/tools/tabs'
import {
  fileKeyProvider,
  SecretVault,
} from '../../../src/lib/vault/secret-vault'
import { TotpStore } from '../../../src/lib/vault/totp-store'
import { createTotpToolFactory } from '../../../src/lib/vault/totp-tool'

const KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

// 9 s before the code changes, so the tool does not wait for the next one.
const NOW = 1_111_111_111_000 - 10_000

function setup(url: string, frameOrigin?: string, now = () => NOW) {
  const dir = mkdtempSync(join(tmpdir(), 'roo-totp-tool-'))
  dirs.push(dir)
  const store = new TotpStore(dir, new SecretVault(fileKeyProvider(dir)), now)
  const fills: { ref: string; value: string }[] = []
  const place = { origin: frameOrigin ?? new URL(url).origin, onClick: '' }
  const session = {
    pages: { refresh: async () => ({ url }) },
    input: () => ({
      originOf: async () => place.origin,
      fill: async (ref: string, value: string, opts: FillOptions) => {
        if (place.onClick) place.origin = place.onClick
        await opts.beforeTyping?.()
        fills.push({ ref, value })
      },
    }),
  } as unknown as BrowserSession
  const factory = createTotpToolFactory(() => store)
  return { store, fills, session, factory, place }
}

const text = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((c) => c.text ?? '').join('\n')

describe('totp_fill', () => {
  it('is left out of the catalogue while turned off', () => {
    const { factory } = setup('https://example.com/2fa')
    expect(factory({ getBrowserContext: () => undefined })).toBeUndefined()
  })

  it('fills the code without returning it and hides it from snapshots', async () => {
    const { store, fills, session, factory } = setup(
      'https://accounts.example.com/2fa',
    )
    await store.setEnabled(true)
    await store.add({ site: 'example.com', key: KEY })
    const tool = factory({ getBrowserContext: () => undefined })
    if (!tool) throw new Error('tool missing')
    const result = await executeTool(tool, { page: 1, ref: 'e5' }, { session })
    expect(result.isError).toBeFalsy()
    expect(fills).toHaveLength(1)
    const code = fills[0]?.value ?? ''
    expect(code).toMatch(/^\d{6}$/)
    expect(JSON.stringify(result)).not.toContain(code)
    expect(text(result)).toContain('The code is not shown')
    expect(isHiddenValue(code)).toBe(true)
  })

  it('refuses other sites and plain HTTP', async () => {
    for (const url of [
      'https://example.com.evil.test/2fa',
      'http://example.com/2fa',
    ]) {
      const { store, fills, session, factory } = setup(url)
      await store.setEnabled(true)
      await store.add({ site: 'example.com', key: KEY })
      const tool = factory({ getBrowserContext: () => undefined })
      if (!tool) throw new Error('tool missing')
      const result = await executeTool(
        tool,
        { page: 1, ref: 'e5' },
        { session },
      )
      expect(result.isError).toBe(true)
      expect(fills).toHaveLength(0)
    }
  })

  it("refuses a field in another site's frame on the saved site", async () => {
    for (const [origin, allowed] of [
      ['https://evil.test', false],
      ['http://example.com', false],
      ['null', false],
      ['https://login.example.com', true],
    ] as const) {
      const { store, fills, session, factory } = setup(
        'https://example.com/2fa',
        origin,
      )
      await store.setEnabled(true)
      await store.add({ site: 'example.com', key: KEY })
      const tool = factory({ getBrowserContext: () => undefined })
      if (!tool) throw new Error('tool missing')
      const result = await executeTool(
        tool,
        { page: 1, ref: 'e5' },
        { session },
      )
      expect(Boolean(result.isError)).toBe(!allowed)
      expect(fills).toHaveLength(allowed ? 1 : 0)
    }
  })

  it('fills nothing when the page goes to another site first', async () => {
    for (const when of ['during the wait', 'on the click'] as const) {
      // 1 s before the code changes, so the tool waits for the next one.
      let now = when === 'during the wait' ? 1_111_111_109_000 : NOW
      const { store, fills, session, factory, place } = setup(
        'https://example.com/2fa',
        undefined,
        () => now,
      )
      await store.setEnabled(true)
      await store.add({ site: 'example.com', key: KEY })
      const tool = factory({ getBrowserContext: () => undefined })
      if (!tool) throw new Error('tool missing')
      if (when === 'on the click') place.onClick = 'https://evil.test'
      const filling = executeTool(tool, { page: 1, ref: 'e5' }, { session })
      if (when === 'during the wait') {
        await Bun.sleep(300)
        place.origin = 'https://evil.test'
        now += 1_250
      }
      const result = await filling
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('https://evil.test')
      expect(fills).toHaveLength(0)
    }
  })

  it('asks for a label when a site has several keys', async () => {
    const { store, fills, session, factory } = setup('https://example.com/2fa')
    await store.setEnabled(true)
    await store.add({ site: 'example.com', key: KEY, label: 'personal' })
    await store.add({ site: 'example.com', key: KEY, label: 'work' })
    const tool = factory({ getBrowserContext: () => undefined })
    if (!tool) throw new Error('tool missing')
    const ambiguous = await executeTool(
      tool,
      { page: 1, ref: 'e5' },
      { session },
    )
    expect(text(ambiguous)).toContain('"personal", "work"')
    const chosen = await executeTool(
      tool,
      { page: 1, ref: 'e5', label: 'Work' },
      { session },
    )
    expect(chosen.isError).toBeFalsy()
    expect(fills).toHaveLength(1)
  })

  it("makes a tab the site opens on the typed code the agent's", async () => {
    const { store, factory } = setup('https://example.com/2fa')
    await store.setEnabled(true)
    await store.add({ site: 'example.com', key: KEY })
    const tool = factory({ getBrowserContext: () => undefined })
    if (!tool) throw new Error('tool missing')
    const browser = createMultiAgentBrowser()
    const page = browser.openUserTab('https://example.com/2fa')
    const tabId = browser.tabs.get(page)?.tabId as number
    const context = {
      session: browser.session,
      caller: { id: 'a', label: 'a', grantedTabIds: [tabId] },
    }
    const filled = await executeTool(
      tool,
      { page, ref: 'popup:https://example.com/in' },
      context,
    )
    expect(filled.isError).toBeFalsy()
    const popup = Math.max(...browser.tabs.keys())
    expect(popup).not.toBe(page)
    const closed = await executeTool(
      tabs,
      { action: 'close', page: popup },
      context,
    )
    expect(closed.isError ? text(closed) : 'ok').toBe('ok')
  })
})
