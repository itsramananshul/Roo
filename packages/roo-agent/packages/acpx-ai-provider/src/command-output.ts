import type { AcpRuntimeEvent } from 'acpx/runtime'

type ToolCallEvent = Extract<AcpRuntimeEvent, { type: 'tool_call' }>

/**
 * How much of a command's output is kept from its start and from its end.
 * Codex shows its model a similar amount. The output is saved with the chat,
 * and a new agent session gets it back as text: without a bound, a few long
 * builds would make that prompt too long for the agent.
 */
const KEPT_CHARS_PER_END = 20_000

/** What a command has printed so far, and how it ended. */
export interface CommandOutput {
  head: string
  tail: string
  /** Characters left out between `head` and `tail`. */
  omitted: number
  exitCode?: number
}

/**
 * Adds what an event says about its command's output. Agents that run commands
 * in a terminal of their own (Codex) send it in pieces in the update's `_meta`,
 * which `patches/acpx@0.19.3.patch` passes on. Returns undefined as long as
 * there is none.
 */
export function readCommandOutput(
  event: ToolCallEvent,
  previous: CommandOutput | undefined,
): CommandOutput | undefined {
  const meta = asRecord((event as { _meta?: unknown })._meta)
  const data = asRecord(
    meta?.terminal_output_delta ?? meta?.terminal_output,
  )?.data
  const exit = asRecord(meta?.terminal_exit)

  let output = previous
  if (typeof data === 'string') output = append(output, data)
  if (exit) output ??= append(undefined, '')
  if (!output) return undefined

  // When pieces were missed, the last update repeats the whole output.
  const ended = event.status === 'completed' || event.status === 'failed'
  const whole = ended ? contentText(event) : ''
  if (whole) output = append(undefined, whole)

  const exitCode = exit?.exit_code ?? asRecord(event.rawOutput)?.exit_code
  return typeof exitCode === 'number' ? { ...output, exitCode } : output
}

/** The output as the step's result, starting with the exit code of a failure. */
export function commandOutputText(output: CommandOutput): string {
  const { head, tail, omitted, exitCode } = output
  const text = omitted
    ? `${head}\n[${omitted} characters left out]\n${tail}`
    : head + tail
  // A cut can split a character in two. Not every JSON parser takes the halves.
  return [exitCode ? `Exit code ${exitCode}` : '', text]
    .filter(Boolean)
    .join('\n')
    .replace(/\p{Surrogate}/gu, '\uFFFD')
}

function append(
  output: CommandOutput | undefined,
  data: string,
): CommandOutput {
  const { head, tail, omitted } = output ?? { head: '', tail: '', omitted: 0 }
  const room = KEPT_CHARS_PER_END - head.length
  const rest = tail + data.slice(room)
  const cut = Math.max(0, rest.length - KEPT_CHARS_PER_END)
  return {
    head: head + data.slice(0, room),
    tail: rest.slice(cut),
    omitted: omitted + cut,
  }
}

function contentText(event: ToolCallEvent): string {
  return (event.content ?? [])
    .map((entry) =>
      entry.type === 'content' && entry.content.type === 'text'
        ? entry.content.text
        : '',
    )
    .join('')
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined
}
