/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { withOpenCodeAsking } from '../../../../src/lib/agents/acp/opencode-asking'

const ask = { edit: { '*': 'ask' }, bash: { '*': 'ask' } }

function configured(content?: string): unknown {
  const env = withOpenCodeAsking({
    MY_KEY: 'v',
    ...(content && { OPENCODE_CONFIG_CONTENT: content }),
  })
  expect(env.MY_KEY).toBe('v')
  return JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? 'null')
}

describe('withOpenCodeAsking', () => {
  it('asks before edits and commands, and keeps the rest', () => {
    expect(configured()).toEqual({ permission: ask })
    expect(configured('{"experimental":{"mcp_timeout":5}}')).toEqual({
      experimental: { mcp_timeout: 5 },
      permission: ask,
    })
  })

  it('leaves what the user set for this agent in Roo', () => {
    expect(
      configured('{ /* mine */ "permission": {"bash": "allow"}, }'),
    ).toEqual({ permission: { ...ask, bash: 'allow' } })
    expect(configured('{"permission":"allow"}')).toEqual({
      permission: 'allow',
    })
  })
})
