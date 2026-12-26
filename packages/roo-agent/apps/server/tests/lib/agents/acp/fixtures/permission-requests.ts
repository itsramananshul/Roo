/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AcpPermissionRequest, AcpxToolCall } from '@roo/acpx-ai-provider'

export type Raw = AcpPermissionRequest['raw']

export const ONCE = {
  optionId: 'once',
  name: 'Yes',
  kind: 'allow_once',
} as const
export const ALWAYS = {
  optionId: 'ever',
  name: 'Ever',
  kind: 'allow_always',
} as const
export const REJECT = {
  optionId: 'no',
  name: 'No',
  kind: 'reject_once',
} as const

export function request(
  toolCall: Partial<Raw['toolCall']>,
  extra: Partial<Raw> = {},
): Raw {
  return {
    sessionId: 's',
    toolCall: { toolCallId: 'call', ...toolCall },
    options: [ALWAYS, ONCE, REJECT],
    ...extra,
  }
}

export const run = (command: string, extra = {}): Raw =>
  request({
    kind: 'execute',
    title: command,
    rawInput: { command, ...extra },
  })

/** The report an agent makes of a call before it asks. */
export const report = (toolCall: Partial<AcpxToolCall>): AcpxToolCall => ({
  type: 'tool_call',
  text: '',
  ...toolCall,
})

/** An agent whose report says the same as its request, as Claude Code's does. */
export const reportOf = ({ toolCall }: Raw): AcpxToolCall =>
  report({
    kind: toolCall.kind ?? undefined,
    rawInput: toolCall.rawInput,
    locations: toolCall.locations ?? undefined,
    content: toolCall.content ?? undefined,
  } as Partial<AcpxToolCall>)
