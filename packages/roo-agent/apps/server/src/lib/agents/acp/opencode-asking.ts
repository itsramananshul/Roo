/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { type ParseError, parse } from 'jsonc-parser'
import { OPENCODE_CONFIG_CONTENT_ENV } from './mcp-tool-timeouts'

/**
 * OpenCode allows edits and shell commands without asking unless its
 * configuration says otherwise, and it has no mode that asks. In Auto and
 * Manual Roo therefore adds these rules to the inline configuration, which
 * OpenCode merges over its files. OpenCode 2 still reads this older form.
 *
 * Rules with a pattern, because a bare "ask" would replace every pattern the
 * user has for the tool.
 */
const ASK = { edit: { '*': 'ask' }, bash: { '*': 'ask' } }

/** `env` with those rules. What the user set inline for Roo's agent wins. */
export function withOpenCodeAsking(
  env: Record<string, string>,
): Record<string, string> {
  const content = env[OPENCODE_CONFIG_CONTENT_ENV]
  const errors: ParseError[] = []
  const config: unknown = content
    ? parse(content, errors, { allowTrailingComma: true })
    : {}
  // OpenCode refuses to start with a configuration it cannot read.
  if (errors.length > 0 || !isRecord(config)) return env
  const { permission } = config
  if (permission !== undefined && !isRecord(permission)) return env
  return {
    ...env,
    [OPENCODE_CONFIG_CONTENT_ENV]: JSON.stringify({
      ...config,
      permission: { ...ASK, ...permission },
    }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
