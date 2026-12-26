/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { createHash } from 'node:crypto'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { type ParseError, parse } from 'jsonc-parser'
import { ROO_MCP_SERVER_NAME } from '../../mcp-manager/manager'
import { OPENCODE_CONFIG_CONTENT_ENV } from './mcp-tool-timeouts'
import type { OpenCodePluginOptions } from './opencode-plugin'
import { openCodePluginSource } from './opencode-plugin.macro' with {
  type: 'macro',
}

/** Inlined at build time; see opencode-plugin.macro.ts. */
const PLUGIN_SOURCE = openCodePluginSource()

/** Also protected as a rule file, see agent-rule-files.ts. */
const PLUGIN_FOLDER = 'opencode-asking'

/** OpenCode loads its plugins before it opens a session, so this is ample. */
const READY_TIMEOUT_MS = 15_000
const READY_POLL_MS = 50

/** What the user reads when OpenCode did not load the plugin. */
export const OPENCODE_CANNOT_ASK_MESSAGE =
  'Roo could not make OpenCode ask before it changes something, so it was not started. Update OpenCode and send the message again, or switch to Full access to let it act without asking.'

export interface OpenCodeAsking {
  env: Record<string, string>
  /** The plugin writes this file once OpenCode asks. */
  ready: string
}

/**
 * Makes OpenCode ask in Auto and Manual. It allows edits, commands and other
 * tool servers unless told otherwise and has no mode that asks, so Roo adds a
 * plugin to its inline configuration (opencode-plugin.ts).
 */
export async function withOpenCodeAsking(input: {
  env: Record<string, string>
  rooDir: string
  sessionKey: string
  /** Tool servers handed to OpenCode besides Roo's own. */
  servers: string[]
}): Promise<OpenCodeAsking> {
  const { env, rooDir, sessionKey, servers } = input
  const folder = join(rooDir, 'agents', PLUGIN_FOLDER)
  // The same path for each start of a session: it is part of what decides
  // whether a running agent can be used again. Not in the plugin's folder,
  // because OpenCode 2 loads a plugin again when something changes there.
  const id = createHash('sha256').update(sessionKey).digest('hex').slice(0, 32)
  const ready = join(rooDir, 'agents', `${PLUGIN_FOLDER}-ready`, id)
  const content = env[OPENCODE_CONFIG_CONTENT_ENV]
  const errors: ParseError[] = []
  const config: unknown = content
    ? parse(content, errors, { allowTrailingComma: true })
    : {}
  // OpenCode says itself what is wrong with a configuration it cannot read.
  if (errors.length > 0 || !isRecord(config)) return { env, ready }
  await writePlugin(folder)
  const options: OpenCodePluginOptions = {
    ready,
    own: ROO_MCP_SERVER_NAME,
    servers,
  }
  const plugins = Array.isArray(config.plugin) ? config.plugin : []
  return {
    ready,
    env: {
      ...env,
      [OPENCODE_CONFIG_CONTENT_ENV]: JSON.stringify({
        ...config,
        plugin: [...plugins, [pathToFileURL(folder).href, options]],
      }),
    },
  }
}

/** Forgets an earlier start, so only the next one can say it is ready. */
export async function forgetOpenCodeReady(ready: string): Promise<void> {
  await rm(ready, { force: true })
}

/** Whether OpenCode loaded the plugin; throws once `signal` aborts. */
export async function isOpenCodeReady(
  ready: string,
  signal?: AbortSignal,
  timeoutMs = READY_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (await exists(ready)) return true
    if (Date.now() >= deadline) return false
    await sleep(READY_POLL_MS, undefined, { signal })
  }
}

async function writePlugin(folder: string): Promise<void> {
  const files = {
    'package.json': JSON.stringify({
      name: 'roo-asks-first',
      version: '1.0.0',
      type: 'module',
      main: 'index.js',
    }),
    'index.js': PLUGIN_SOURCE,
  }
  await mkdir(folder, { recursive: true })
  for (const [name, text] of Object.entries(files)) {
    const path = join(folder, name)
    const present = await readFile(path, 'utf8').catch(() => undefined)
    // Unchanged files are left alone: a running OpenCode 2 watches them.
    if (present !== text) await writeFile(path, text)
  }
}

function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
