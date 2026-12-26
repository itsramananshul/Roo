import { type FC, useRef } from 'react'
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from '@/components/ai-elements/reasoning'

/** Longer than folding takes, also on a busy computer. */
const FOLDED_AFTER_MS = 1_000

/**
 * The agent's thoughts; they fold up by themselves when it has finished.
 *
 * The browser keeps a reader's place by holding the topmost block in view. If
 * that is the end of these thoughts, folding would pull the answer below them
 * out of sight. So they don't count while they fold, unless their heading is
 * in view: then that is what stays.
 */
export const Thinking: FC<{ text: string; isStreaming: boolean }> = ({
  text,
  isStreaming,
}) => {
  const blockRef = useRef<HTMLDivElement>(null)

  const keepPlace = (open: boolean) => {
    const block = blockRef.current
    const transcript = block?.closest('[role="log"]')
    if (open || !block || !transcript) return
    const startsInView =
      block.getBoundingClientRect().top >=
      transcript.getBoundingClientRect().top
    if (startsInView) return
    block.style.setProperty('overflow-anchor', 'none')
    setTimeout(
      () => block.style.removeProperty('overflow-anchor'),
      FOLDED_AFTER_MS,
    )
  }

  return (
    <Reasoning
      ref={blockRef}
      className="w-full"
      isStreaming={isStreaming}
      onOpenChange={keepPlace}
    >
      <ReasoningTrigger />
      <ReasoningContent>{text}</ReasoningContent>
    </Reasoning>
  )
}
