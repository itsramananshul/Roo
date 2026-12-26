import { afterEach, expect, it, spyOn } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { act } from '@roo/browser-mcp/tools/act'
import { pageHoldGuard } from '@roo/browser-mcp/tools/framework'
import { BrowserMcpModule } from '../../../../src/api/services/mcp/browser-mcp-module'

const handler = spyOn(act, 'handler')
const saved = { ...pageHoldGuard }
afterEach(() => {
  handler.mockRestore()
  Object.assign(pageHoldGuard, saved)
})

it('Stop ends work a busy page made Roo hand back to the agent', async () => {
  pageHoldGuard.busyProbeAfterMs = 10
  pageHoldGuard.busyGraceMs = 60
  let work: AbortSignal | undefined
  handler.mockImplementation((_args, ctx) => {
    work = ctx.signal
    return new Promise(() => {})
  })
  const run = new AbortController()
  const module = new BrowserMcpModule({
    version: 'test',
    browserSession: {
      pageUi: {
        supported: true,
        pendingDialog: () => undefined,
        pendingNavigation: () => undefined,
      },
      pages: {
        getInfo: () => ({ pageId: 1, url: 'https://form.example' }),
        getTabId: () => undefined,
        getAttachedSession: () => ({
          Runtime: { evaluate: () => new Promise(() => {}) },
        }),
      },
    } as unknown as BrowserSession,
    conversationRuns: {
      activeRun: (conversationId) =>
        ({
          conversationId,
          runId: 'run',
          panelsVisible: false,
          signal: run.signal,
          associateTabs: () => true,
          markWorkingTabs: () => true,
        }) as never,
    },
    tabGroups: { addCreatedPages: () => {} },
  })
  const { token } = module.createLease({
    conversationId: crypto.randomUUID(),
    readOnly: false,
    outputFileAccess: createBrowserOutputFileAccess(),
    source: 'chat',
  })
  const server = module.createMcpServer({ leaseToken: token }) as unknown as {
    _registeredTools: Record<
      string,
      { handler: (args: object, extra: object) => Promise<unknown> }
    >
  }
  const request = new AbortController()
  const reply = await server._registeredTools.act?.handler(
    { page: 1, kind: 'click', ref: 'e1', diff: 'none' },
    { mcpReq: { signal: request.signal } },
  )
  expect(JSON.stringify(reply)).toContain('repeat the same call')
  // The connection of a finished call is closed; the work goes on.
  request.abort()
  expect(work?.aborted).toBe(false)
  run.abort(new Error('stopped by the user'))
  expect(work?.aborted).toBe(true)
})
