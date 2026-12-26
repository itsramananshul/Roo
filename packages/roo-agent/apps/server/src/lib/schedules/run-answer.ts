import type { UIMessageChunk } from 'ai'

/** What the history keeps of a finished run, as the app reads it itself. */
export interface RunAnswer {
  result: string
  finalResult: string
  executionLog: string
}

/** The answer in the chunks of a chat, or undefined if it never got to one. */
export function runAnswer(
  chunks: readonly UIMessageChunk[],
): RunAnswer | undefined {
  let result = ''
  let step = ''
  let finished = false
  const steps: string[] = []
  for (const chunk of chunks) {
    if (chunk.type === 'text-delta') {
      result += chunk.delta
      step += chunk.delta
    } else if (chunk.type === 'tool-input-available') {
      if (step.trim()) steps.push(step.trim())
      step = ''
    } else if (chunk.type === 'finish') {
      finished = true
    }
  }
  if (!finished) return undefined
  const finalResult = step.trim() || result.trim()
  if (finalResult) steps.push(finalResult)
  return { result, finalResult, executionLog: steps.join('\n\n') }
}
