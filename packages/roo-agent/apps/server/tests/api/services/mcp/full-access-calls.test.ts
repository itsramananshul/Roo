import { afterAll, afterEach, describe, expect, it, spyOn } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { act } from '@roo/browser-mcp/tools/act'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import {
  BrowserMcpModule,
  type BrowserToolLease,
} from '../../../../src/api/services/mcp/browser-mcp-module'
import { mcpInstructionsFor } from '../../../../src/api/services/mcp/mcp-prompt'

// Stands in for the click: only what the tool is told about the chat counts.
const handler = spyOn(act, 'handler')

afterEach(() => handler.mockReset())
// Later test files need the real click.
afterAll(() => handler.mockRestore())

const module = new BrowserMcpModule({
  version: 'test',
  browserSession: {
    pages: {
      getInfo: () => ({ pageId: 1, url: 'https://shop.example' }),
      getTabId: () => undefined,
      getSession: async () => ({
        session: {
          Page: {
            getNavigationHistory: async () => ({
              currentIndex: 0,
              entries: [{ id: 0, url: 'https://shop.example' }],
            }),
          },
        },
      }),
    },
  } as unknown as BrowserSession,
  conversationRuns: {
    activeRun: (conversationId) =>
      ({
        conversationId,
        runId: 'run',
        panelsVisible: false,
        signal: new AbortController().signal,
        associateTabs: () => true,
        markWorkingTabs: () => true,
      }) as never,
  },
  tabGroups: { addCreatedPages: () => {} },
})

function lease(source?: string, accessMode?: ChatAccessMode): BrowserToolLease {
  return module.createLease({
    conversationId: crypto.randomUUID(),
    readOnly: false,
    outputFileAccess: createBrowserOutputFileAccess(),
    source,
    accessMode,
  })
}

type Click = () => Promise<boolean | undefined>

/** A click over one connection; answers whether it counted as Full access. */
function connect(leaseToken?: string): Click {
  const server = module.createMcpServer({ leaseToken }) as unknown as {
    _registeredTools: Record<
      string,
      { handler: (args: Record<string, unknown>) => Promise<unknown> }
    >
  }
  return async () => {
    handler.mockClear()
    handler.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] })
    await server._registeredTools.act?.handler({
      page: 1,
      kind: 'click',
      ref: 'e1',
      diff: 'none',
    })
    expect(handler).toHaveBeenCalledTimes(1)
    return handler.mock.calls[0]?.[1].fullAccess
  }
}

describe('a browser call knows whether its chat is in Full access', () => {
  for (const source of ['chat', 'acp']) {
    it(`for the ${source} agent`, async () => {
      expect(await connect(lease(source, 'full').token)()).toBe(true)
      expect(await connect(lease(source, 'auto').token)()).toBe(false)
      expect(await connect(lease(source, 'manual').token)()).toBe(false)
    })
  }

  it('at the moment of the call, on a connection opened earlier', async () => {
    const chat = lease('acp', 'manual')
    const click = connect(chat.token)
    expect(await click()).toBe(false)
    chat.updateTurn?.({ accessMode: 'full' })
    expect(await click()).toBe(true)
    chat.updateTurn?.({ accessMode: 'auto' })
    expect(await click()).toBe(false)
  })

  it('and hears of a stricter mode while it runs, not of a wider one', async () => {
    const chat = lease('acp', 'auto')
    await connect(chat.token)()
    const stricter = handler.mock.calls[0]?.[1].stricterAccessMode
    expect(stricter?.()).toBeUndefined()
    chat.updateTurn?.({ accessMode: 'full' })
    expect(stricter?.()).toBeUndefined()
    chat.updateTurn?.({ accessMode: 'manual' })
    expect(stricter?.()).toBe('manual')
    chat.updateTurn?.({ accessMode: 'auto' })
    expect(stricter?.()).toBeUndefined()
  })

  it('and treats an unknown mode as not Full access', async () => {
    expect(await connect(lease('chat').token)()).toBeFalsy()
    expect(await connect()()).toBeFalsy()
  })

  it('gives Full access tool descriptions that do not say to ask first', () => {
    const descriptions = (leaseToken?: string) =>
      (
        module.createMcpServer({ leaseToken }) as unknown as {
          _registeredTools: Record<string, { description: string }>
        }
      )._registeredTools
    const full = descriptions(lease('chat', 'full').token)
    const auto = descriptions(lease('chat', 'auto').token)

    expect(auto.tabs?.description).toContain(
      'ask once with ask_user kind `approval`',
    )
    expect(full.tabs?.description).toContain('Full access')
    expect(full.tabs?.description).not.toMatch(
      /ask_user|approval|approved|confirm|ask the user/i,
    )

    expect(auto.webmcp?.description).toContain('confirm with the user first')
    expect(full.webmcp?.description).not.toMatch(/confirm|ask the user/i)

    expect(auto.native_prompt?.description).toContain('or ask the user')
    expect(full.native_prompt?.description).not.toMatch(/ask the user/i)

    expect(auto.ask_user?.description).toContain('Pause and ask the user')
    expect(full.ask_user?.description).not.toMatch(
      /(?<!an ")approval|pause and ask|wait for a yes/i,
    )
  })

  it('tells a chat without a stored mode the same as one in Full access', () => {
    const told = (leaseToken?: string) => {
      const server = module.createMcpServer({ leaseToken }) as unknown as {
        server: { _instructions?: string }
        _registeredTools: Record<string, { description: string }>
      }
      return {
        instructions: server.server._instructions,
        descriptions: Object.entries(server._registeredTools).map(
          ([name, tool]) => [name, tool.description],
        ),
      }
    }
    const unset = told(lease('chat').token)

    expect(unset.instructions).toBe(mcpInstructionsFor(true))
    expect(unset).toEqual(told(lease('chat', 'full').token))
    expect(unset).not.toEqual(told(lease('chat', 'auto').token))
    // An outside client has no mode at all: nobody gave it Full access.
    expect(told().instructions).toBe(mcpInstructionsFor(false))
  })
})
