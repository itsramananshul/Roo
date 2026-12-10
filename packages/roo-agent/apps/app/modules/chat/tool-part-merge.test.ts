import { describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import { getMessageSegments } from '@/screens/sidepanel/index/getMessageSegments'
import { buildRunTimeline } from './run-timeline'
import { mergeDuplicateToolParts } from './tool-part-merge'

type Part = UIMessage['parts'][number]
const INTERRUPTED =
  'Interrupted before this tool finished. No result was recorded.'

/** One ACP call as chats saved before the dynamic-tool fix stored it. */
function storedTwice(
  id: string,
  title: string,
  resultIn: 'static' | 'dynamic',
): Part[] {
  const interrupted = {
    state: 'output-error',
    errorText: INTERRUPTED,
    providerExecuted: true,
  }
  const done = {
    state: 'output-available',
    output: `${title} result`,
    providerExecuted: true,
  }
  return [
    {
      type: `tool-${title}`,
      toolCallId: id,
      input: { input: title },
      ...(resultIn === 'static' ? done : interrupted),
    },
    {
      type: 'dynamic-tool',
      toolName: title,
      toolCallId: id,
      input: { input: title },
      ...(resultIn === 'dynamic' ? done : interrupted),
    },
  ] as unknown as Part[]
}

const message = (parts: Part[]) =>
  ({ id: 'm1', role: 'assistant', parts }) as UIMessage

describe('mergeDuplicateToolParts', () => {
  it('keeps the copy with the result, once, where the call first appeared', () => {
    const parts = [
      { type: 'step-start' },
      ...storedTwice('t1', 'Read a.ts', 'dynamic'),
      { type: 'text', text: 'Checking.' },
      ...storedTwice('t2', 'bun test', 'static'),
    ] as Part[]
    const merged = mergeDuplicateToolParts(parts) as unknown as Array<
      Record<string, unknown>
    >
    expect(merged.map((part) => part.type)).toEqual([
      'step-start',
      'dynamic-tool',
      'text',
      'tool-bun test',
    ])
    expect(merged[1]?.state).toBe('output-available')
    expect(merged[3]?.state).toBe('output-available')
    expect(JSON.stringify(merged)).not.toContain('Interrupted')
  })

  it('leaves a message without duplicates untouched', () => {
    const parts = storedTwice('t1', 'Read a.ts', 'dynamic').slice(1)
    expect(mergeDuplicateToolParts(parts)).toBe(parts)
  })

  it('shows each step once in the side panel and the run timeline', () => {
    const saved = message([
      ...storedTwice('t1', 'Read a.ts', 'dynamic'),
      ...storedTwice('t2', 'bun test', 'static'),
    ])
    const [batch] = getMessageSegments(saved, true, false)
    expect(batch?.type).toBe('tool-batch')
    const tools = batch?.type === 'tool-batch' ? batch.tools : []
    expect(tools.map((tool) => tool.toolCallId)).toEqual(['t1', 't2'])
    expect(tools.every((tool) => tool.state === 'output-available')).toBe(true)

    const user = {
      id: 'u1',
      role: 'user',
      parts: [{ type: 'text', text: 'go' }],
    } as UIMessage
    const [turn] = buildRunTimeline([user, saved])
    expect(turn?.entries).toHaveLength(2)
  })
})
