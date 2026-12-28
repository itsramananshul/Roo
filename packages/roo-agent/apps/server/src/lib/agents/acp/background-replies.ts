import type { AcpSessionRecord, AcpSessionStore } from 'acpx/runtime'

/** What an ACP agent said after its turn had already ended. */
export interface AcpBackgroundReply {
  agentId: string
  conversationId: string
  text: string
}

/**
 * The agent's own text in acpx's saved session conversation, in order. A
 * background task's answer is appended here even when acpx routes it after
 * the turn's event stream closed.
 */
export function agentConversationText(record: AcpSessionRecord): string {
  const texts: string[] = []
  for (const message of record.messages ?? []) {
    if (!message || typeof message !== 'object' || !('Agent' in message)) {
      continue
    }
    const agent = message.Agent as {
      content?: Array<{ Text?: unknown }>
    }
    for (const part of agent?.content ?? []) {
      if (typeof part?.Text === 'string' && part.Text.length > 0) {
        texts.push(part.Text)
      }
    }
  }
  return texts.join('\n\n')
}

/** A session store that also reports every record acpx saves. */
export class ObservedAcpSessionStore implements AcpSessionStore {
  constructor(
    private readonly base: AcpSessionStore,
    private readonly onSave: (record: AcpSessionRecord) => void,
  ) {}

  load(sessionId: string): Promise<AcpSessionRecord | undefined> {
    return this.base.load(sessionId)
  }

  async save(record: AcpSessionRecord): Promise<void> {
    await this.base.save(record)
    this.onSave(record)
  }
}
