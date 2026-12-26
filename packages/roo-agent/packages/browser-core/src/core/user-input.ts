import type { CdpConnection, SessionId } from './connection'

const WORLD = 'roo-user-input'

/**
 * How long after a page asked to navigate its navigation may still start.
 * The two events come from different processes, so either can be first.
 */
const REQUEST_WINDOW_MS = 2_000
const REQUEST_LAG_MS = 100

/** Reports every real key, click and touch; scripts cannot make these. */
function inputScript(binding: string): string {
  return `(() => {
    const report = (event) => { if (event.isTrusted) globalThis[${JSON.stringify(binding)}]?.('') }
    for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown']) {
      addEventListener(type, report, { capture: true, passive: true })
    }
  })()`
}

/**
 * Calls `onInput` whenever someone uses a page: types or clicks in it or in
 * one of its frames, or navigates it from the browser (address bar, reload,
 * bookmark). A page that navigates by itself says so first and does not
 * count. Input an agent sends counts too, so only watch a page that no agent
 * is working in.
 *
 * `sessions` are the page's own and those of its cross-origin frames.
 */
export async function watchUserInput(
  connection: CdpConnection,
  sessions: readonly SessionId[],
  onInput: () => void,
): Promise<() => void> {
  const { onSessionEvent } = connection
  if (!onSessionEvent) throw new Error('This connection cannot tell tabs apart')
  const binding = `__rooInput_${crypto.randomUUID().replaceAll('-', '')}`
  const requestedAt = new Map<string, number>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const mine = new Set(sessions)

  const on = (event: string, handler: (params: unknown) => void) =>
    onSessionEvent.call(connection, event, (params, sessionId) => {
      if (mine.has(sessionId)) handler(params)
    })
  const offs = [
    on('Runtime.bindingCalled', (params) => {
      if ((params as { name?: string }).name === binding) onInput()
    }),
    on('Page.frameRequestedNavigation', (params) => {
      requestedAt.set((params as { frameId: string }).frameId, Date.now())
    }),
    on('Page.frameStartedNavigating', (params) => {
      const { frameId } = params as { frameId: string }
      const timer = setTimeout(() => {
        timers.delete(timer)
        const asked = requestedAt.get(frameId) ?? 0
        if (Date.now() - asked > REQUEST_WINDOW_MS) onInput()
      }, REQUEST_LAG_MS)
      timers.add(timer)
    }),
  ]

  const undo = await Promise.all(
    sessions.map(async (sessionId) => {
      const { Page, Runtime } = connection.session(sessionId)
      await Promise.all([Page.enable(), Runtime.enable()])
      await Runtime.addBinding({
        name: binding,
        executionContextName: WORLD,
      })
      const { identifier } = await Page.addScriptToEvaluateOnNewDocument({
        source: inputScript(binding),
        worldName: WORLD,
        runImmediately: true,
      })
      return () =>
        Promise.all([
          Page.removeScriptToEvaluateOnNewDocument({ identifier }),
          Runtime.removeBinding({ name: binding }),
        ])
    }),
  )
  return () => {
    for (const off of offs) off()
    for (const timer of timers) clearTimeout(timer)
    // The page may be gone by now.
    for (const remove of undo) void remove().catch(() => undefined)
  }
}
