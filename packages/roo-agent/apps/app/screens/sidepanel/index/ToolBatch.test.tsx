import { describe, expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  getMessageSegments,
  type ToolInvocationState,
} from './getMessageSegments'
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

  it('shows an unfinished step in an older batch as running, not stopped', () => {
    const html = renderToStaticMarkup(
      createElement(ToolBatch, {
        tools: [
          {
            toolCallId: 't1',
            toolName: 'Bash',
            state: 'input-available',
            input: { command: 'sleep 10' },
            output: undefined,
          },
        ],
        isLastBatch: false,
        isLastMessage: true,
        isStreaming: true,
      }),
    )
    expect(html).not.toContain('lucide-circle-stop')
    expect(html).not.toContain('aria-label="Stopped"')
    expect(html).toContain('animate-spin')
  })

  it('says a failed step could not do what it tried and shows the reason on hover', () => {
    const errorText = 'navigate failed: ERR_NAME_NOT_RESOLVED'
    const html = renderToStaticMarkup(
      createElement(ToolBatch, {
        tools: [
          {
            toolCallId: 't1',
            toolName: 'navigate',
            state: 'output-error',
            input: { url: 'https://nosuch.example' },
            output: undefined,
            errorText,
          },
        ],
        isLastBatch: true,
        isLastMessage: true,
        isStreaming: true,
      }),
    )
    expect(html).toContain('Could not open')
    expect(html).toContain('nosuch.example')
    expect(html).not.toContain('Opened')
    expect(html).toContain(`title="${errorText}"`)
  })

  it('does not show a step whose tool reported an error as done', () => {
    const [batch] = getMessageSegments(
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolCallId: 't1',
            toolName: 'navigate',
            state: 'output-available',
            input: { url: 'https://nosuch.example' },
            output: {
              content: [{ type: 'text', text: 'navigate failed' }],
              isError: true,
            },
          },
        ],
      },
      true,
      true,
    )
    if (batch?.type !== 'tool-batch') throw new Error('expected a tool batch')
    const render = (isStreaming: boolean) =>
      renderToStaticMarkup(
        createElement(ToolBatch, {
          tools: batch.tools,
          isLastBatch: true,
          isLastMessage: true,
          isStreaming,
        }),
      )

    expect(render(true)).toContain('lucide-circle-x')
    expect(render(true)).not.toContain('lucide-check')
    expect(render(false)).toContain('0 of 1 steps done')
  })
})
