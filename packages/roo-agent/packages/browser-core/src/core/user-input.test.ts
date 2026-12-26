import { describe, expect, it } from 'bun:test'
import type { CdpConnection } from './connection'
import { watchUserInput } from './user-input'

/** A connection with one page session and one session of a frame in it. */
function setup() {
  const handlers = new Map<
    string,
    Set<(params: unknown, sessionId: string) => void>
  >()
  const scripts = new Map<string, string>()
  let binding = ''
  const session = (id: string) => ({
    Page: {
      enable: async () => {},
      addScriptToEvaluateOnNewDocument: async () => {
        scripts.set(id, binding)
        return { identifier: id }
      },
      removeScriptToEvaluateOnNewDocument: async () => {
        scripts.delete(id)
      },
    },
    Runtime: {
      enable: async () => {},
      addBinding: async ({ name }: { name: string }) => {
        binding = name
      },
      removeBinding: async () => {},
    },
  })
  const connection = {
    session,
    onSessionEvent: (
      event: string,
      handler: (params: unknown, sessionId: string) => void,
    ) => {
      const set = handlers.get(event) ?? new Set()
      handlers.set(event, set.add(handler))
      return () => set.delete(handler)
    },
  } as unknown as CdpConnection
  const fire = (event: string, params: unknown, sessionId = 'page') => {
    for (const handler of handlers.get(event) ?? []) handler(params, sessionId)
  }
  const input = (sessionId: string) =>
    fire('Runtime.bindingCalled', { name: binding, payload: '' }, sessionId)
  return { connection, fire, input, scripts }
}

const NAVIGATING = 'Page.frameStartedNavigating'
const REQUESTED = 'Page.frameRequestedNavigation'

describe('watchUserInput', () => {
  it('reports input in the page and its frames, not in other pages', async () => {
    const { connection, input } = setup()
    let inputs = 0
    await watchUserInput(connection, ['page', 'frame'], () => inputs++)
    input('elsewhere')
    expect(inputs).toBe(0)
    input('page')
    input('frame')
    expect(inputs).toBe(2)
  })

  it('reports a navigation from the address bar, not one by the page', async () => {
    const { connection, fire } = setup()
    let inputs = 0
    await watchUserInput(connection, ['page'], () => inputs++)
    fire(REQUESTED, { frameId: 'main' })
    fire(NAVIGATING, { frameId: 'main' })
    // The same two events the other way round.
    fire(NAVIGATING, { frameId: 'inner' })
    fire(REQUESTED, { frameId: 'inner' })
    await Bun.sleep(130)
    expect(inputs).toBe(0)
    fire(NAVIGATING, { frameId: 'typed' })
    await Bun.sleep(130)
    expect(inputs).toBe(1)
  })

  it('leaves nothing behind when stopped', async () => {
    const { connection, fire, input, scripts } = setup()
    let inputs = 0
    const stop = await watchUserInput(connection, ['page'], () => inputs++)
    expect(scripts.size).toBe(1)
    fire(NAVIGATING, { frameId: 'typed' })
    stop()
    input('page')
    await Bun.sleep(130)
    expect(inputs).toBe(0)
    expect(scripts.size).toBe(0)
  })
})
