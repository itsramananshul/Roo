/**
 * Several agents at once in a real browser: a headless Roo browser with a
 * throwaway profile, driven by the production BrowserSession and browser
 * tools, with one caller identity per simultaneous conversation.
 *
 * Opt-in: runs only when ROO_BINARY names a separate test copy of the browser, e.g.
 *   ROO_BINARY="/opt/roo-test-browser/Roo Navigator" \
 *     bun test tests/browser/concurrent-agents.integration.test.ts
 * A path into the installed Roo is refused unless ROO_TEST_ALLOW_INSTALLED_BROWSER=1.
 * It picks free ports of its own and never touches a running Roo.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CdpBackend } from '@roo/browser-core/backends/cdp'
import { BrowserSession } from '@roo/browser-core/core/session'
import {
  type TabCaller,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import { download } from '@roo/browser-mcp/tools/download'
import { executeTool, type ToolResult } from '@roo/browser-mcp/tools/framework'
import { navigate } from '@roo/browser-mcp/tools/navigate'
import { snapshot } from '@roo/browser-mcp/tools/snapshot'
import { tabs } from '@roo/browser-mcp/tools/tabs'
import {
  BROWSER_STATE_DIR_ENV,
  BROWSER_SWITCHES,
  browserSwitch,
} from '@roo/shared/constants/browser-interface'
import {
  assertSafeTestBrowserBinary,
  INSTALLED_ROO_PORTS,
  resolveTestBrowserBinary,
} from '../__helpers__/test-safety'

const browserBinary = resolveTestBrowserBinary()
const BINARY = browserBinary.binary
if (!BINARY && browserBinary.skipReason) console.log(browserBinary.skipReason)
const AGENTS = 8
/** Ports the user's own Roo uses; never bind or probe them. */
const RESERVED_PORTS = INSTALLED_ROO_PORTS

const textOf = (result: ToolResult) =>
  result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')

async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer()
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        const value = typeof address === 'object' && address ? address.port : 0
        server.close(() => resolve(value))
      })
    })
    if (!RESERVED_PORTS.has(port)) return port
  }
}

async function waitForCdp(port: number): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.ok) return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('CDP did not come up')
}

describe.skipIf(!BINARY)('several agents in a real browser', () => {
  let browserProcess: ChildProcess | undefined
  let profile = ''
  let outputDir = ''
  let previousRooDir: string | undefined
  let previousStateDir: string | undefined
  let site: ReturnType<typeof Bun.serve> | undefined
  let cdp: CdpBackend | undefined
  let session: BrowserSession

  beforeAll(async () => {
    assertSafeTestBrowserBinary(BINARY as string)
    profile = mkdtempSync(join(tmpdir(), 'roo-concurrency-it-'))
    outputDir = mkdtempSync(join(tmpdir(), 'roo-concurrency-out-'))
    previousRooDir = process.env.ROO_DIR
    previousStateDir = process.env[BROWSER_STATE_DIR_ENV]
    process.env.ROO_DIR = outputDir
    process.env[BROWSER_STATE_DIR_ENV] = outputDir

    site = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        const file = url.pathname.match(/^\/file\/(\d+)$/)
        if (file) {
          return new Response(`report ${file[1]}\n`, {
            headers: {
              'content-type': 'text/csv',
              'content-disposition': `attachment; filename="report-${file[1]}.csv"`,
            },
          })
        }
        const page = url.pathname.match(/^\/page\/(\d+)/)
        const n = page?.[1] ?? '0'
        return new Response(
          `<!doctype html><title>Agent ${n}</title><h1>Agent ${n}</h1><a href="/file/${n}">Get report ${n}</a>`,
          { headers: { 'content-type': 'text/html' } },
        )
      },
    })

    const cdpPort = await freePort()
    browserProcess = spawn(
      BINARY as string,
      [
        '--no-first-run',
        '--no-default-browser-check',
        '--use-mock-keychain',
        BROWSER_SWITCHES.DISABLE_EXTENSIONS,
        BROWSER_SWITCHES.DISABLE_SERVER,
        BROWSER_SWITCHES.DISABLE_SERVER_UPDATER,
        browserSwitch(BROWSER_SWITCHES.MCP_PORT, await freePort()),
        browserSwitch(BROWSER_SWITCHES.EXTENSION_PORT, await freePort()),
        '--headless=new',
        `--user-data-dir=${profile}`,
        `--remote-debugging-port=${cdpPort}`,
        'about:blank',
      ],
      {
        stdio: 'ignore',
        env: {
          ...process.env,
          ROO_DIR: outputDir,
          [BROWSER_STATE_DIR_ENV]: outputDir,
        },
      },
    )
    await waitForCdp(cdpPort)
    cdp = new CdpBackend({ port: cdpPort })
    await cdp.connect()
    session = new BrowserSession(cdp)
  }, 60_000)

  afterAll(async () => {
    await cdp?.disconnect().catch(() => {})
    browserProcess?.kill('SIGTERM')
    await new Promise((resolve) => setTimeout(resolve, 500))
    if (browserProcess && browserProcess.exitCode === null) {
      browserProcess.kill('SIGKILL')
    }
    site?.stop(true)
    if (previousRooDir === undefined) delete process.env.ROO_DIR
    else process.env.ROO_DIR = previousRooDir
    if (previousStateDir === undefined)
      delete process.env[BROWSER_STATE_DIR_ENV]
    else process.env[BROWSER_STATE_DIR_ENV] = previousStateDir
    rmSync(profile, { recursive: true, force: true })
    rmSync(outputDir, { recursive: true, force: true })
  })

  it(`runs ${AGENTS} agents side by side without crossing tabs or files`, async () => {
    const base = `http://127.0.0.1:${site?.port}`
    const front = await session.pages.getActive()
    const callers: TabCaller[] = Array.from({ length: AGENTS }, (_, i) => ({
      id: `conversation:it-${i}`,
      label: `run ${i}`,
    }))

    const results = await Promise.all(
      callers.map(async (caller, i) => {
        const ctx = { session, caller }
        const opened = await executeTool(
          tabs,
          { action: 'new', url: 'about:blank' },
          ctx,
        )
        const page = (opened.structuredContent as { page: number }).page
        const navigated = await executeTool(
          navigate,
          { page, url: `${base}/page/${i}` },
          ctx,
        )
        const snap = textOf(await executeTool(snapshot, { page }, ctx))
        const ref = snap.match(
          new RegExp(`link "Get report ${i}"[^\\n]*?\\[ref=(e\\d+)\\]`),
        )?.[1]
        const downloaded = ref
          ? await executeTool(download, { page, ref }, ctx)
          : undefined
        const active = await executeTool(tabs, { action: 'active' }, ctx)
        return { page, navigated, snap, ref, downloaded, active }
      }),
    )

    const pages = results.map((r) => r.page)
    expect(new Set(pages).size).toBe(AGENTS)
    results.forEach((r, i) => {
      expect(r.navigated.isError).toBeFalsy()
      expect(textOf(r.navigated)).toContain(`/page/${i}`)
      expect(r.snap).toContain(`Agent ${i}`)
      expect(r.ref).toBeDefined()
      expect(r.downloaded?.isError).toBeFalsy()
      const path = (r.downloaded?.structuredContent as { path?: string })
        ?.path as string
      expect(path.endsWith(`report-${i}.csv`)).toBe(true)
      expect(readFileSync(path, 'utf8')).toBe(`report ${i}\n`)
      expect(
        (r.active.structuredContent as { page: { pageId: number } }).page
          .pageId,
      ).toBe(r.page)
      const tabId = session.pages.getTabId(r.page) as number
      expect(tabOwnershipOf(session).get(tabId)?.ownerId).toBe(callers[i]?.id)
    })

    // Every agent tries its neighbour's tab at once: all refused, and no
    // page moved.
    const intrusions = await Promise.all(
      callers.map((caller, i) =>
        executeTool(
          navigate,
          {
            page: pages[(i + 1) % AGENTS],
            url: `${base}/page/999`,
          },
          { session, caller },
        ),
      ),
    )
    for (const intrusion of intrusions) {
      expect(intrusion.isError).toBe(true)
      expect(textOf(intrusion)).toContain('another agent')
    }
    for (const [i, page] of pages.entries()) {
      expect(session.pages.getInfo(page)?.url).toContain(`/page/${i}`)
    }
    // The user's front tab never changed.
    expect((await session.pages.getActive())?.targetId).toBe(front?.targetId)
  }, 120_000)
})
