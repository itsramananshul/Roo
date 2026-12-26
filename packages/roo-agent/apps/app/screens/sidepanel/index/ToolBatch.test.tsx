import { describe, expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ToolInvocationState } from './getMessageSegments'
import { ToolBatch } from './ToolBatch'

function stepText(state: ToolInvocationState): string {
  const html = renderToStaticMarkup(
    createElement(ToolBatch, {
      tools: [
        {
          toolCallId: 't1',
          toolName: 'Terminal',
          state,
          input: { command: 'bun test' },
          output: undefined,
        },
      ],
      isLastBatch: true,
      isLastMessage: true,
      isStreaming: true,
    }),
  )
  return html.replace(/<[^>]+>/g, '')
}

describe('ToolBatch', () => {
  it('says a step is running until it has finished', () => {
    // A coding agent's step stays in this state while it runs.
    expect(stepText('input-streaming')).toContain('Running “bun test”')
    expect(stepText('output-available')).toContain('Ran “bun test”')
  })
})
