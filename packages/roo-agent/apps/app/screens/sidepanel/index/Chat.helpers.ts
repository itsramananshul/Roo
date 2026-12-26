import type { Provider } from '@/components/chat/chatComponentTypes'
import type { ChatErrorProps } from './ChatError'

/** The words on the composer's tab button. */
export function attachedTabsLabel(count: number): string {
  if (count === 0) return 'Tabs'
  return count === 1 ? '1 tab' : `${count} tabs`
}

export type BuildChatErrorPropsInput = {
  chatError?: Error | null
  selectedProvider?: Pick<Provider, 'type'>
  retryLastTurn: () => void | Promise<void>
}

export function buildChatErrorProps({
  chatError,
  selectedProvider,
  retryLastTurn,
}: BuildChatErrorPropsInput): ChatErrorProps | null {
  if (!chatError) return null

  return {
    error: chatError,
    onRetry: () => {
      void retryLastTurn()
    },
    providerType: selectedProvider?.type,
  }
}
