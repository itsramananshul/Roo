import type { AcpRuntime } from 'acpx/runtime'
import { extendClients } from './extend-clients'
import type { AcpxAgentStart } from './types'

/** The parts of acpx's client this needs. */
interface Client {
  options?: { agentProcessEnv?: Record<string, string> }
  initializeResult?: { agentInfo?: { name?: string } | null }
  hasLiveConnection?: () => boolean
  start?: (...args: unknown[]) => Promise<void>
  prompt?: (...args: unknown[]) => Promise<unknown>
}

/** Where acpx passes the signal that ends a prompt. */
const PROMPT_AUTHORITY = 5

/**
 * Calls `onStart` before each start of the agent and holds every prompt back
 * until that start is ready.
 *
 * It has to sit inside acpx: a saved session is started only when its first
 * prompt is on the way, and an agent that died is started again without a word
 * to the host. By the time of a prompt the agent has opened its session.
 */
export async function checkAgentStarts(
  runtime: AcpRuntime,
  onStart: () => Promise<AcpxAgentStart>,
): Promise<void> {
  const extend = (client: Client) => {
    const { options } = client
    const start = client.start?.bind(client)
    const prompt = client.prompt?.bind(client)
    const isLive = client.hasLiveConnection?.bind(client)
    if (!options || !start || !prompt || !isLive) throw unsupported()
    const env = options.agentProcessEnv
    let current: AcpxAgentStart | undefined
    client.start = async (...args) => {
      if (!isLive()) {
        current = undefined
        const next = await onStart()
        options.agentProcessEnv = { ...env, ...next.env }
        current = next
      }
      await start(...args)
    }
    client.prompt = async (...args) => {
      if (!current) throw unsupported()
      const signal = signalOf(args[PROMPT_AUTHORITY])
      const ready = current.ready(
        client.initializeResult?.agentInfo?.name,
        signal,
      )
      // acpx takes only the signal's own reason for a stop.
      await ready.finally(() => signal?.throwIfAborted())
      return prompt(...args)
    }
  }
  await extendClients(runtime, extend, unsupported)
}

function signalOf(authority: unknown): AbortSignal | undefined {
  return (authority as { signal?: AbortSignal } | undefined)?.signal
}

function unsupported(): Error {
  return new Error(
    'This version of acpx cannot check how the agent was started, so your message was not sent.',
  )
}
