/**
 * @public
 */
export interface GlowMessage {
  conversationId: string
  /** The tab is a running run's working tab: glow overlay and favicon dot. */
  isActive: boolean
  showConfetti?: boolean
}
