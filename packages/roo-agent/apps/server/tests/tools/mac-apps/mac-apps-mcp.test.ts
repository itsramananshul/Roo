import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { executeTool } from '@roo/browser-mcp/tools/framework'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { BrowserMcpModule } from '../../../src/api/services/mcp/browser-mcp-module'
import { askUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import { createMacAppsToolFactory } from '../../../src/tools/mac-apps/mcp-tool'
import type {
  ScriptOutcome,
  ScriptRequest,
} from '../../../src/tools/mac-apps/script'

const APPS = {
  apps: [
    {
      pid: 101,
      name: 'TextEdit',
      bundleId: 'com.apple.TextEdit',
      frontmost: true,
      hidden: false,
      windows: [{ index: 0, title: 'Untitled', subrole: 'AXStandardWindow' }],
    },
  ],
}

const session = { pages: {} } as unknown as BrowserSession

function scope(mode: () => ChatAccessMode | undefined, conversationId = 'c1') {
  return {
    conversationId,
    getBrowserContext: () => undefined,
    getAccessMode: mode,
  }
}

describe('mac_apps over /mcp', () => {
  it('is offered only in Full access on macOS to a leased conversation', () => {
    const darwin = createMacAppsToolFactory({ platform: 'darwin' })
    expect(darwin(scope(() => 'full'))?.name).toBe('mac_apps')
    expect(darwin(scope(() => 'auto'))).toBeUndefined()
    expect(darwin(scope(() => 'manual'))).toBeUndefined()
    expect(darwin(scope(() => undefined))).toBeUndefined()
    expect(
      darwin({
        getBrowserContext: () => undefined,
        getAccessMode: () => 'full',
      }),
    ).toBeUndefined()
    const linux = createMacAppsToolFactory({ platform: 'linux' })
    expect(linux(scope(() => 'full'))).toBeUndefined()
  })

  it('runs an action through the shared mac_apps operations', async () => {
    const calls: ScriptRequest[] = []
    const run = async (req: ScriptRequest): Promise<ScriptOutcome> => {
      calls.push(req)
      return { ok: true, value: APPS }
    }
    const tool = createMacAppsToolFactory({ platform: 'darwin', run })(
      scope(() => 'full'),
    )
    if (!tool) throw new Error('expected mac_apps')
    const result = await executeTool(tool, { action: 'apps' }, { session })
    expect(result.isError).toBeFalsy()
    expect(calls[0]?.mode).toBe('apps')
    const text = result.content
      .map((item) => (item.type === 'text' ? item.text : ''))
      .join('\n')
    expect(text).toContain('TextEdit')
  })

  it('refuses when the conversation left Full access after the catalogue was built', async () => {
    let mode: ChatAccessMode = 'full'
    let ran = false
    const tool = createMacAppsToolFactory({
      platform: 'darwin',
      run: async () => {
        ran = true
        return { ok: true, value: APPS }
      },
    })(scope(() => mode))
    if (!tool) throw new Error('expected mac_apps')
    mode = 'auto'
    const result = await executeTool(tool, { action: 'apps' }, { session })
    expect(result.isError).toBe(true)
    expect(ran).toBe(false)
  })

  it.if(process.platform === 'darwin')(
    'appears in an ACP lease catalogue by access mode, and never for other leases',
    () => {
      const module = new BrowserMcpModule({
        version: 'test',
        browserSession: session,
        conversationRuns: { activeRun: () => undefined },
        tabGroups: { addCreatedPages: () => {} },
      })
      const tools = (leaseToken: string) =>
        Object.keys(
          (
            module.createMcpServer({ leaseToken }) as unknown as {
              _registeredTools: Record<string, unknown>
            }
          )._registeredTools,
        )
      const base = {
        conversationId: 'conv',
        readOnly: false,
        outputFileAccess: createBrowserOutputFileAccess(),
      }
      const acp = module.createLease({
        ...base,
        source: 'acp',
        accessMode: 'auto',
      })
      expect(tools(acp.token)).not.toContain('mac_apps')
      acp.updateTurn?.({ accessMode: 'full' })
      expect(tools(acp.token)).toContain('mac_apps')

      // The native agent's lease carries no mode: it has mac_apps already.
      const native = module.createLease({ ...base, source: 'chat' })
      expect(tools(native.token)).not.toContain('mac_apps')

      const readOnly = module.createLease({
        ...base,
        readOnly: true,
        source: 'acp',
        accessMode: 'full',
      })
      expect(tools(readOnly.token)).not.toContain('mac_apps')
    },
  )
})

describe('a destructive control over /mcp', () => {
  const TREE = {
    app: { pid: 101, name: 'TextEdit', bundleId: 'com.apple.TextEdit' },
    windows: ['Untitled'],
    root: { kind: 'window', index: 0, title: 'Untitled' },
    truncated: false,
    node: {
      role: 'AXWindow',
      title: 'Untitled',
      x: 0,
      y: 0,
      w: 600,
      h: 400,
      path: [],
      c: [
        { role: 'AXButton', title: 'Delete', x: 10, y: 10, w: 60, h: 20 },
        { role: 'AXButton', title: 'Erase', x: 90, y: 10, w: 60, h: 20 },
      ],
    },
  }

  /** mac_apps with a stubbed Mac, and the refs of its two buttons. */
  async function openDocument() {
    const conversationId = crypto.randomUUID()
    const pressed: string[] = []
    const factory = createMacAppsToolFactory({
      platform: 'darwin',
      run: async (req) => {
        if (req.mode === 'act') {
          pressed.push(req.target.title ?? '')
          return { ok: true, value: { did: 'AXPress' } }
        }
        return { ok: true, value: req.mode === 'tree' ? TREE : APPS }
      },
    })
    const call = async (
      args: Record<string, unknown>,
      options: { callBudgetMs?: number; signal?: AbortSignal } = {},
    ) => {
      // Every /mcp request builds its catalogue anew.
      const tool = factory(scope(() => 'full', conversationId))
      if (!tool) throw new Error('expected mac_apps')
      const result = await executeTool(tool, args, { session, ...options })
      return result.content
        .map((item) => (item.type === 'text' ? item.text : ''))
        .join('\n')
    }
    const refOf = (tree: string, title: string) => {
      const ref = tree.match(new RegExp(`\\[(e\\d+)\\] Button "${title}"`))?.[1]
      if (!ref) throw new Error(`no ref for ${title}`)
      return ref
    }
    const tree = await call({ action: 'tree' })
    return {
      call,
      pressed,
      cards: () => askUserBroker.list(conversationId),
      pressDelete: { action: 'press', ref: refOf(tree, 'Delete') },
      pressErase: { action: 'press', ref: refOf(tree, 'Erase') },
    }
  }

  it('is pressed at once, and the user sees no question', async () => {
    const mac = await openDocument()
    const cards: unknown[] = []
    const stop = askUserBroker.subscribe(() => cards.push(...mac.cards()))
    expect(await mac.call(mac.pressDelete)).toContain('Pressed Button "Delete"')
    expect(await mac.call(mac.pressErase)).toContain('Pressed Button "Erase"')
    stop()
    expect(mac.pressed).toEqual(['Delete', 'Erase'])
    expect(cards).toEqual([])
  })
})
