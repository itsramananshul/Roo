import { Square, Volume2 } from 'lucide-react'
import { type FC, useEffect, useState, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { MessageAction } from '@/components/ai-elements/message'

/**
 * Read-aloud for one assistant message, using the browser's speechSynthesis.
 *
 * Only one message speaks at a time across the panel, so the "which message
 * is speaking" state is module-level: starting another message stops the
 * first, and its button flips back to the play icon.
 */

let speakingId: string | undefined
const listeners = new Set<() => void>()

function setSpeaking(id: string | undefined) {
  speakingId = id
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Strips Markdown syntax that would otherwise be read out as symbols. */
function speakableText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' code block omitted. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\|?[-:\s|]+\|[-:\s|]*$/gm, '')
    .replace(/[*_~>|#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export const ReadAloudButton: FC<{ messageId: string; text: string }> = ({
  messageId,
  text,
}) => {
  const current = useSyncExternalStore(
    subscribe,
    () => speakingId,
    () => undefined,
  )
  const [supported] = useState(
    () => typeof window !== 'undefined' && 'speechSynthesis' in window,
  )
  const isSpeaking = current === messageId

  // Leaving the conversation (unmount) stops this message's speech.
  useEffect(
    () => () => {
      if (speakingId === messageId) {
        window.speechSynthesis?.cancel()
        setSpeaking(undefined)
      }
    },
    [messageId],
  )

  if (!supported || !text.trim()) return null

  const toggle = () => {
    const synth = window.speechSynthesis
    if (isSpeaking) {
      synth.cancel()
      setSpeaking(undefined)
      return
    }
    synth.cancel()
    const utterance = new SpeechSynthesisUtterance(speakableText(text))
    utterance.lang = navigator.language || 'en-US'
    utterance.onend = () => {
      if (speakingId === messageId) setSpeaking(undefined)
    }
    utterance.onerror = (event) => {
      if (speakingId === messageId) setSpeaking(undefined)
      // `interrupted`/`canceled` are our own stop or a newer message starting.
      if (event.error !== 'interrupted' && event.error !== 'canceled') {
        toast.error('Read aloud isn’t available right now.')
      }
    }
    setSpeaking(messageId)
    synth.speak(utterance)
  }

  return (
    <MessageAction
      label={isSpeaking ? 'Stop reading' : 'Read aloud'}
      tooltip={isSpeaking ? 'Stop reading' : 'Read aloud'}
      onClick={toggle}
      aria-pressed={isSpeaking}
    >
      {isSpeaking ? (
        <Square className="size-3" fill="currentColor" />
      ) : (
        <Volume2 className="size-3" />
      )}
    </MessageAction>
  )
}
