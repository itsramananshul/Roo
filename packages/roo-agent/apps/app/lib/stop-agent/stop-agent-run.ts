import { requestConversationStop } from '@/modules/chat/conversation-run-client'
import type { StopAgentStorage } from './stop-agent-storage'

export interface StopAgentRunDeps {
  /** Lets a view that shows the conversation settle itself. */
  tellViews(signal: StopAgentStorage): Promise<void>
  resolveServerUrl(): Promise<string>
  fetch?: typeof fetch
}

/**
 * Stops the run behind a page's Stop button. The request goes out from here
 * as well: the panel may be closed or show another chat, and then no view
 * would ask the server. Stopping a run that already stopped does nothing.
 */
export async function stopAgentRun(
  conversationId: string,
  deps: StopAgentRunDeps,
): Promise<void> {
  const [, stopped] = await Promise.all([
    deps
      .tellViews({ conversationId, timestamp: Date.now() })
      .catch(() => undefined),
    deps
      .resolveServerUrl()
      .then((url) => requestConversationStop(url, conversationId, deps.fetch))
      .catch(() => false),
  ])
  if (!stopped) {
    // biome-ignore lint/suspicious/noConsole: MV3 background failures otherwise have no durable diagnostic surface.
    console.warn('[stop-agent] The server did not confirm the stop')
  }
}
