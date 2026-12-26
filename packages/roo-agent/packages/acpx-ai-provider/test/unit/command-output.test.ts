import { describe, expect, test } from 'bun:test'
import type { AcpRuntimeEvent } from 'acpx/runtime'
import { EventTranslator } from '../../src/convert-events'

// The shapes codex-acp 2.18 sends, as the patched acpx passes them on.
const event = (fields: Record<string, unknown>) =>
  ({
    type: 'tool_call',
    tag: 'tool_call_update',
    toolCallId: 't1',
    title: 'tool call',
    text: fields.status ? `tool call (${fields.status})` : 'tool call',
    ...fields,
  }) as AcpRuntimeEvent
const command = event({
  tag: 'tool_call',
  title: 'npm test',
  status: 'in_progress',
  text: 'npm test (in_progress): npm test',
  rawInput: { command: 'npm test', cwd: '/proj' },
  content: [{ type: 'terminal', terminalId: 't1' }],
  _meta: { terminal_info: { cwd: '/proj', terminal_id: 't1' } },
})
const output = (data: string) =>
  event({ _meta: { terminal_output_delta: { data, terminal_id: 't1' } } })
const exit = (exitCode: number | null) => ({
  terminal_exit: { exit_code: exitCode, signal: null, terminal_id: 't1' },
})

function outcome(events: AcpRuntimeEvent[]) {
  const translator = new EventTranslator({ generateId: () => 'id' })
  const parts = events.flatMap((each) => translator.translate(each))
  const call = parts.find((part) => part.type === 'tool-call')
  const result = parts.find((part) => part.type === 'tool-result')
  return {
    input: call?.input,
    result: result?.result as string,
    failed: result?.isError === true,
  }
}

describe('output of a command the agent ran', () => {
  test('streamed pieces are joined and the input is unchanged', () => {
    expect(
      outcome([
        command,
        output('one\n'),
        output('two\n'),
        event({ status: 'completed', _meta: exit(0) }),
      ]),
    ).toEqual({
      input: '{"command":"npm test","cwd":"/proj"}',
      result: 'one\ntwo\n',
      failed: false,
    })
  })

  test('output that comes only with the last update is used', () => {
    for (const key of ['terminal_output_delta', 'terminal_output']) {
      const _meta = { [key]: { data: 'no such script' }, ...exit(1) }
      expect(
        outcome([command, event({ status: 'failed', _meta })]),
      ).toMatchObject({ result: 'Exit code 1\nno such script', failed: true })
    }
  })

  test('the whole output replaces pieces when some were missed', () => {
    const whole = 'x'.repeat(600)
    expect(
      outcome([
        command,
        output('x'),
        event({
          status: 'completed',
          content: [
            { type: 'content', content: { type: 'text', text: whole } },
          ],
          text: `tool call (completed): ${whole.slice(0, 499)}…`,
          _meta: exit(0),
        }),
      ]).result,
    ).toBe(whole)
  })

  test('a silent command does not show its input as the result', () => {
    const end = (status: string, exitCode: number | null) =>
      outcome([command, event({ status, _meta: exit(exitCode) })]).result
    expect(end('completed', 0)).toBe('')
    expect(end('failed', 7)).toBe('Exit code 7')
    expect(end('failed', null)).not.toContain('npm test')
  })

  test('a file search shows what it found, not only its exit code', () => {
    const search = event({
      tag: 'tool_call',
      title: "Search for 'todo'",
      status: 'in_progress',
      text: "Search for 'todo' (in_progress)",
    })
    const end = (status: string, exitCode: number) =>
      event({ status, rawOutput: { exit_code: exitCode } })
    expect(
      outcome([search, output('a.ts: todo\n'), end('completed', 0)]).result,
    ).toBe('a.ts: todo\n')
    expect(
      outcome([search, output('no such folder\n'), end('failed', 2)]).result,
    ).toBe('Exit code 2\nno such folder\n')
  })

  test('a very long output keeps its start and end', () => {
    const { result } = outcome([
      command,
      output('first line\n'),
      ...Array.from({ length: 100 }, () => output('😀'.repeat(999))),
      output('\nlast line'),
      event({ status: 'completed', _meta: exit(0) }),
    ])
    expect(result.length).toBeLessThan(41_000)
    expect(result).toStartWith('first line\n')
    expect(result).toEndWith('\nlast line')
    const [, left] = result.match(/\n\[(\d+) characters left out\]\n/) ?? []
    expect(Number(left)).toBe(11 + 199_800 + 10 - 40_000)
    // No half characters where it was cut: UTF-8 would not keep them.
    expect(Buffer.from(result).toString()).toBe(result)
  })
})
