import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Who is behind the work that runs right now, so that the one place that
 * sends commands to the browser knows on whose behalf it sends each of them.
 * It follows the work through awaits and timers, also after the tool call
 * that began it has returned.
 */
export interface Actor {
  /** The agent, as in TabCaller.id. */
  id: string
  /**
   * True for work that may do anything in a page: the agent's own script, or
   * a tool acting on an element. Otherwise a script sent to a page only reads.
   */
  acting: boolean
}

const storage = new AsyncLocalStorage<Actor | undefined>()

export function currentActor(): Actor | undefined {
  return storage.getStore()
}

/** Runs `work` for an agent. */
export function actingFor<T>(actor: Actor, work: () => T): T {
  return storage.run(actor, work)
}

/** Runs `work` as something the current agent does to a page, if any is. */
export function actingOnPage<T>(work: () => T): T {
  const actor = storage.getStore()
  return actor ? storage.run({ ...actor, acting: true }, work) : work()
}

/** Runs Roo's own work, which no agent is behind. */
export function actingForNobody<T>(work: () => T): T {
  return storage.run(undefined, work)
}
