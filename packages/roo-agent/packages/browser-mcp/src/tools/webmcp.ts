import type {
  ToolRespondedEvent,
  ToolsAddedEvent,
  ToolsRemovedEvent,
  Tool as WebMcpTool,
} from '@roo/cdp-protocol/domains/web-mcp'
import { z } from 'zod/v4'
import {
  abortableDelay,
  defineTool,
  errorResult,
  type ToolContext,
  textResult,
  throwIfAborted,
} from './framework'
import { writeTempToolOutputFile } from './output-file'
import { getPageMonitor, monitorState, type PageMonitor } from './page-monitor'
import { wrapUntrusted } from './trust-boundary'

/** How long `list` lets the replayed toolsAdded events arrive after enable. */
const TOOLS_SETTLE_MS = 300
const OUTPUT_INLINE_MAX_CHARS = 10_000

interface WebMcpState {
  tools: Map<string, WebMcpTool>
  pending: Map<string, (event: ToolRespondedEvent) => void>
  /** Responses that arrived before their invokeTool call resolved. */
  early: Map<string, ToolRespondedEvent>
  listening: boolean
  /** The browser has no WebMCP command; do not enable it again. */
  unsupported?: string
  /** Fingerprint of the catalog last announced in a normal tool result. */
  announced?: string
}

function toolKey(frameId: string, name: string): string {
  return `${frameId}\u0000${name}`
}

function forgetFrameTools(state: WebMcpState, frameId?: string): void {
  if (frameId === undefined) {
    state.tools.clear()
    return
  }
  for (const [key, tool] of state.tools) {
    if (tool.frameId === frameId) state.tools.delete(key)
  }
}

function stateFor(monitor: PageMonitor): WebMcpState {
  return monitorState(monitor, 'webmcp', () => ({
    tools: new Map(),
    pending: new Map(),
    early: new Map(),
    listening: false,
  }))
}

/** Enables WebMCP on the monitor session; returns a reason when unavailable. */
async function enableWebMcp(
  monitor: PageMonitor,
  signal?: AbortSignal,
): Promise<{ state: WebMcpState; unavailable?: string }> {
  const state = stateFor(monitor)
  if (state.unsupported) return { state, unavailable: state.unsupported }
  if (!state.listening) {
    monitor.on('WebMCP.toolsAdded', (params) => {
      for (const tool of (params as ToolsAddedEvent).tools) {
        state.tools.set(toolKey(tool.frameId, tool.name), tool)
      }
    })
    monitor.on('WebMCP.toolsRemoved', (params) => {
      for (const tool of (params as ToolsRemovedEvent).tools) {
        state.tools.delete(toolKey(tool.frameId, tool.name))
      }
    })
    monitor.on('WebMCP.toolResponded', (params) => {
      const event = params as ToolRespondedEvent
      const resolve = state.pending.get(event.invocationId)
      if (resolve) resolve(event)
      else state.early.set(event.invocationId, event)
    })
    // A document that goes away sends no toolsRemoved: forget its tools.
    monitor.on('Page.frameNavigated', (params) => {
      const frame = (params as { frame?: { id?: string; parentId?: string } })
        .frame
      if (!frame?.id) return
      forgetFrameTools(state, frame.parentId ? frame.id : undefined)
    })
    monitor.on('Page.frameDetached', (params) => {
      const frameId = (params as { frameId?: string }).frameId
      if (frameId) forgetFrameTools(state, frameId)
    })
    state.listening = true
  }
  try {
    let fresh = false
    await monitor.enableOnce('WebMCP', async () => {
      fresh = true
      await monitor.session.WebMCP.enable()
    })
    await monitor
      .enableOnce('Page', () => monitor.session.Page.enable())
      .catch(() => {})
    if (fresh) await abortableDelay(TOOLS_SETTLE_MS, signal)
    return { state }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // Only an unknown CDP command is permanent. Aborts and transient errors
    // must not hide the page's tools for the rest of the session.
    if (
      /(?:WebMCP(?:\.[\w-]+)?['"]?\s+(?:wasn't found|was not found|not found|does not exist|not supported)|method['"]?\s+(?:wasn't found|was not found|not found|does not exist|not supported)|unknown method|no such method)/i.test(
        message,
      )
    ) {
      state.unsupported = message
    }
    return { state, unavailable: message }
  }
}

/**
 * A one-line announcement of the page's WebMCP tools for ordinary tool
 * results (navigate, snapshot): returned the first time a page declares tools
 * and whenever the set changes, null otherwise. Names only; schemas stay
 * behind `webmcp list`, so the announcement costs a line, not a catalog.
 */
export async function webMcpCatalogNotice(
  session: Parameters<typeof getPageMonitor>[0],
  pageId: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const monitor = await getPageMonitor(session, pageId)
    const { state, unavailable } = await enableWebMcp(monitor, signal)
    if (unavailable) return null
    const names = [
      ...new Set([...state.tools.values()].map((t) => t.name)),
    ].sort()
    const fingerprint = names.join('\u0000')
    if (fingerprint === (state.announced ?? '')) return null
    const before = state.announced
    state.announced = fingerprint
    if (names.length === 0) {
      return before ? 'This page no longer declares WebMCP tools.' : null
    }
    const shown = names.slice(0, 12).map((name) => JSON.stringify(name))
    const more =
      names.length > shown.length
        ? ` and ${names.length - shown.length} more`
        : ''
    return `This page ${before ? 'now declares' : 'declares'} ${names.length} WebMCP tool(s): ${shown.join(', ')}${more}. Prefer them over clicking when one fits: webmcp action="list" shows their schemas, action="call" runs one.`
  } catch {
    return null
  }
}

function formatTool(tool: WebMcpTool, mainFrameOnly: boolean): string {
  const flags = [
    tool.annotations?.readOnly && 'read-only',
    tool.annotations?.consequential && 'consequential',
    tool.annotations?.untrustedContent && 'untrusted-output',
  ]
    .filter(Boolean)
    .join(', ')
  const schema = tool.inputSchema
    ? `\n  input: ${JSON.stringify(tool.inputSchema)}`
    : ''
  const frame = mainFrameOnly ? '' : ` [frame ${tool.frameId}]`
  return `- ${tool.name}${frame}${flags ? ` (${flags})` : ''}: ${tool.description}${schema}`
}

export const webmcp = defineTool({
  name: 'webmcp',
  description:
    "Use tools a website declares through WebMCP (navigator.modelContext). `list` shows the page's declared tools with their input schemas; `call` invokes one by name with JSON input and waits for its result. Prefer a site's WebMCP tool over clicking when one fits the task. Tools marked consequential change state on the site: confirm with the user first unless they asked for that action.",
  fullAccessDescription:
    "Use tools a website declares through WebMCP (navigator.modelContext). `list` shows the page's declared tools with their input schemas; `call` invokes one by name with JSON input and waits for its result. Prefer a site's WebMCP tool over clicking when one fits the task. Tools marked consequential change state on the site: use them when the task calls for that action.",
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      action: z.enum(['list', 'call']).default('list'),
      tool: z.string().min(1).optional().describe('call: tool name.'),
      input: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('call: arguments object matching the tool input schema.'),
      frameId: z
        .string()
        .optional()
        .describe('call: frame id when several frames declare the same name.'),
    })
    .strict(),
  annotations: {
    title: 'Site WebMCP tools',
    readOnlyHint: false,
    openWorldHint: true,
  },
  handler: async (args, ctx) => {
    const monitor = await getPageMonitor(ctx.session, args.page)
    const { state, unavailable } = await enableWebMcp(monitor, ctx.signal)
    throwIfAborted(ctx.signal)
    if (unavailable) {
      return textResult(
        'This site exposes no WebMCP tools (WebMCP is not available in this browser build).',
        { page: args.page, available: false, tools: [] },
      )
    }
    const tools = [...state.tools.values()]
    const frames = new Set(tools.map((tool) => tool.frameId))

    if (args.action === 'list') {
      if (tools.length === 0) {
        return textResult('This site exposes no WebMCP tools.', {
          page: args.page,
          available: true,
          tools: [],
        })
      }
      const origin = ctx.session.pages.getInfo(args.page)?.url ?? 'unknown'
      const text = tools
        .map((tool) => formatTool(tool, frames.size <= 1))
        .join('\n')
      return textResult(
        `${tools.length} WebMCP tool(s):\n${wrapUntrusted(text, origin)}`,
        {
          page: args.page,
          available: true,
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            frameId: tool.frameId,
            inputSchema: tool.inputSchema ?? null,
            annotations: tool.annotations ?? {},
          })),
        },
      )
    }

    if (!args.tool) return errorResult('webmcp call: tool is required.')
    const candidates = tools.filter(
      (tool) =>
        tool.name === args.tool &&
        (args.frameId === undefined || tool.frameId === args.frameId),
    )
    if (candidates.length === 0) {
      return errorResult(
        `webmcp call: no tool named "${args.tool}" on this page. Use action "list".`,
      )
    }
    if (candidates.length > 1) {
      return errorResult(
        `webmcp call: "${args.tool}" is declared by several frames (${candidates
          .map((tool) => tool.frameId)
          .join(', ')}); pass frameId.`,
      )
    }
    const target = candidates[0] as WebMcpTool
    // The page answers the invocation, unless its document goes away first
    // (a navigation, reload, removed frame or closed tab): then no answer
    // ever comes, so those end the wait too.
    const gone = await watchInvocationGone(ctx, monitor, target)
    let response: ToolRespondedEvent | { lost: string }
    let invocationId = ''
    let stopListening = () => {}
    try {
      throwIfAborted(ctx.signal)
      ;({ invocationId } = await monitor.session.WebMCP.invokeTool({
        frameId: target.frameId,
        toolName: target.name,
        input: args.input ?? {},
      }))
      response = await Promise.race([
        new Promise<ToolRespondedEvent>((resolve, reject) => {
          const onAbort = () => {
            stopListening()
            state.pending.delete(invocationId)
            void monitor.session.WebMCP.cancelInvocation({
              invocationId,
            }).catch(() => {})
            reject(ctx.signal?.reason ?? new Error('aborted'))
          }
          stopListening = () =>
            ctx.signal?.removeEventListener('abort', onAbort)
          if (ctx.signal?.aborted) {
            onAbort()
            return
          }
          const early = state.early.get(invocationId)
          if (early) {
            state.early.delete(invocationId)
            stopListening()
            resolve(early)
            return
          }
          ctx.signal?.addEventListener('abort', onAbort, { once: true })
          state.pending.set(invocationId, (event) => {
            stopListening()
            state.pending.delete(invocationId)
            resolve(event)
          })
        }),
        gone.promise.then((lost) => ({ lost })),
      ])
    } finally {
      stopListening()
      gone.dispose()
      state.pending.delete(invocationId)
    }

    if ('lost' in response) {
      return errorResult(
        `webmcp call ${target.name}: no answer: ${response.lost} before the tool answered. Check the page (snapshot) before calling it again; the tool may or may not have acted.`,
      )
    }
    const origin = ctx.session.pages.getInfo(args.page)?.url ?? 'unknown'
    if (response.status !== 'Completed') {
      // The page can choose the error's text, so it is as untrusted as output.
      const detail = responseFailure(response)
      return errorResult(
        `webmcp call ${target.name}: ${response.status}${detail ? `\n${wrapUntrusted(detail, origin)}` : ''}`,
      )
    }
    const output =
      typeof response.output === 'string'
        ? response.output
        : JSON.stringify(response.output ?? null, null, 2)
    if (output.length <= OUTPUT_INLINE_MAX_CHARS) {
      return textResult(wrapUntrusted(output, origin), {
        page: args.page,
        tool: target.name,
        status: response.status,
        output: response.output ?? null,
      })
    }
    const excerpt = wrapUntrusted(
      output.slice(0, OUTPUT_INLINE_MAX_CHARS),
      origin,
    )
    try {
      const path = await writeTempToolOutputFile({
        toolName: 'webmcp',
        extension: 'json',
        content: output,
      })
      return textResult(
        `${excerpt}\n\nOutput truncated; full output (${output.length} chars) saved to: ${path}`,
        { page: args.page, tool: target.name, status: response.status, path },
      )
    } catch (error) {
      const saveError = error instanceof Error ? error.message : String(error)
      return textResult(
        `${excerpt}\n\nOutput truncated; full output (${output.length} chars) could not be saved to a Roo output file: ${saveError}`,
        {
          page: args.page,
          tool: target.name,
          status: response.status,
          outputWriteFailed: true,
          error: saveError,
        },
      )
    }
  },
})

/** The site tool's error text, from the first non-empty place it was sent in. */
function responseFailure(response: ToolRespondedEvent): string | undefined {
  const candidates: unknown[] = [
    response.errorText,
    response.exception?.value,
    response.exception?.unserializableValue,
    response.exception?.description,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      if (candidate.trim() !== '') return candidate
      continue
    }
    if (candidate !== undefined && candidate !== null) {
      try {
        const text =
          typeof candidate === 'object'
            ? JSON.stringify(candidate)
            : String(candidate)
        if (text && text !== '{}' && text !== 'null') return text
      } catch {
        // Try the next place.
      }
    }
  }
  return undefined
}

/**
 * Resolves with a reason once the invoked tool's document is gone: the page
 * removed the tool, the frame navigated or detached, or the tab closed.
 */
async function watchInvocationGone(
  ctx: ToolContext,
  monitor: PageMonitor,
  target: WebMcpTool,
): Promise<{ promise: Promise<string>; dispose: () => void }> {
  const offs: Array<() => void> = []
  let settle: (reason: string) => void = () => {}
  const promise = new Promise<string>((resolve) => {
    settle = resolve
  })
  offs.push(
    monitor.on('WebMCP.toolsRemoved', (params) => {
      const removed = (params as ToolsRemovedEvent).tools.some(
        (tool) => tool.frameId === target.frameId && tool.name === target.name,
      )
      if (removed)
        settle('the page removed the tool (it navigated or reloaded)')
    }),
    monitor.on('Page.frameNavigated', (params) => {
      const frame = (params as { frame?: { id?: string } }).frame
      if (frame?.id === target.frameId) settle('the page navigated')
    }),
    monitor.on('Page.frameDetached', (params) => {
      if ((params as { frameId?: string }).frameId === target.frameId)
        settle("the tool's frame was removed")
    }),
  )
  try {
    offs.push(
      ctx.session.protocol.Target.on('detachedFromTarget', (params) => {
        if (params.sessionId === monitor.sessionId) settle('the tab closed')
      }),
    )
  } catch {
    // Test doubles may not expose Target events.
  }
  await monitor
    .enableOnce('Page', () => monitor.session.Page.enable())
    .catch(() => {})
  return {
    promise,
    dispose: () => {
      for (const off of offs) off()
    },
  }
}
