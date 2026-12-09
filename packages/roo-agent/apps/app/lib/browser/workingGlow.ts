import type { GlowMessage } from '@/entrypoints/glow.content/GlowMessage'

export interface WorkingGlowEffects {
  /** Asks the background which conversation's run works in this tab. */
  pull(): Promise<string | undefined>
  show(): void
  hide(): void
  mark(): void
  unmark(): void
  celebrate(): void
}

/**
 * The page side of the working-tab glow and favicon dot. The background
 * pushes a message when a tab starts or stops being worked in, but a push
 * reaches only the page that is there at that moment, so the page also pulls
 * the current state whenever it starts, is restored, or becomes visible, and
 * while lit it re-checks now and then: a lost "off" must not leave a tab
 * glowing or dotted after the agent is done with it.
 */
export class WorkingGlow {
  private activeConversationId: string | null = null
  /** Counts pushes, so a pull answered before a later push cannot undo it. */
  private pushes = 0

  constructor(private readonly effects: WorkingGlowEffects) {}

  get conversationId(): string | null {
    return this.activeConversationId
  }

  receive(message: GlowMessage): void {
    this.pushes += 1
    if (message.isActive) {
      this.light(message.conversationId)
    } else if (message.conversationId === this.activeConversationId) {
      this.activeConversationId = null
      this.effects.hide()
      this.effects.unmark()
      if (message.showConfetti) this.effects.celebrate()
    }
  }

  /** Asks the background and follows its answer, unless a push came first. */
  async sync(): Promise<void> {
    const pushes = this.pushes
    let conversationId: string | undefined
    try {
      conversationId = await this.effects.pull()
    } catch {
      return
    }
    if (pushes !== this.pushes) return
    if (conversationId) {
      this.light(conversationId)
    } else if (this.activeConversationId) {
      this.activeConversationId = null
      this.effects.hide()
      this.effects.unmark()
    }
  }

  /** The overlay goes while the page is hidden; the dot stays for the tab strip. */
  hidden(): void {
    this.effects.hide()
  }

  /** The page is unloading or entering the back/forward cache. */
  left(): void {
    this.activeConversationId = null
    this.effects.hide()
    this.effects.unmark()
  }

  private light(conversationId: string): void {
    this.activeConversationId = conversationId
    this.effects.show()
    this.effects.mark()
  }
}
