/**
 * A command's output through the real acpx runtime.
 *
 * Codex sends the output and exit code of its commands only in a tool update's
 * `_meta`. acpx drops that field unless `patches/acpx@0.19.3.patch` is applied,
 * and the step was then saved without its output. The updates below have the
 * shape codex-acp 2.18 sends.
 */

import { expect, test } from 'bun:test'
import { join } from 'node:path'

const probeScript = join(
  import.meta.dir,
  '..',
  'helpers',
  'tool-result-probe.ts',
)

test('a command is reported with its output and exit code', async () => {
  const start = (toolCallId: string) => ({
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'echo out; exit 7',
    kind: 'execute',
    status: 'in_progress',
    content: [{ type: 'terminal', terminalId: toolCallId }],
    rawInput: { command: "/bin/zsh -lc 'echo out; exit 7'", cwd: '/proj' },
    _meta: { terminal_info: { cwd: '/proj', terminal_id: toolCallId } },
  })
  const output = (toolCallId: string, data: string) => ({
    sessionUpdate: 'tool_call_update',
    toolCallId,
    _meta: { terminal_output_delta: { data, terminal_id: toolCallId } },
  })
  const end = (toolCallId: string, status: string, exitCode: number) => ({
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status,
    _meta: {
      terminal_exit: {
        exit_code: exitCode,
        signal: null,
        terminal_id: toolCallId,
      },
    },
  })
  const updates = [
    start('passed'),
    output('passed', 'one\n'),
    output('passed', 'two\n'),
    end('passed', 'completed', 0),
    start('failed'),
    output('failed', 'out\n'),
    end('failed', 'failed', 7),
  ]

  const child = Bun.spawn(
    [process.execPath, probeScript, JSON.stringify(updates)],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  await child.exited
  const line = stdout.trim().split('\n').at(-1)
  if (!line) throw new Error(`probe printed nothing: ${stderr}`)
  expect(JSON.parse(line)).toMatchObject([
    { toolCallId: 'passed', result: 'one\ntwo\n' },
    { toolCallId: 'failed', result: 'Exit code 7\nout\n', isError: true },
  ])
}, 30_000)
