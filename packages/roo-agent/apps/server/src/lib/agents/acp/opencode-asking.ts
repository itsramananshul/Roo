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
import type { AcpxAgentStart } from '@roo/acpx-ai-provider'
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

/** OpenCode 1 loads its plugins before it opens a session, 2 soon after. */
const READY_TIMEOUT_MS = 15_000
const READY_POLL_MS = 50

/** What the user reads when OpenCode did not say that it asks. */
export const OPENCODE_CANNOT_ASK_MESSAGE =
  'OpenCode did not confirm in time that it will ask before it changes something, so your message was not sent to it. It may still be setting up: send the message again in a moment. If this keeps happening, update OpenCode, or switch to Full access to let it act without asking.'

/** What a session needs to start OpenCode so that it asks. */
export interface OpenCodeAsking {
  /** Holds one file per started OpenCode, written once that one asks. */
  ready: string
  /** Where the plugin is written. */
  plugin: string
  /** The user's inline settings; missing when OpenCode cannot read them. */
  config?: Record<string, unknown>
  /** Tool servers handed to OpenCode besides Roo's own. */
  servers: string[]
  /** Else the agent counts as OpenCode only if it says so when it starts. */
  isOpenCode: boolean
}

/**
 * Makes OpenCode ask in Auto and Manual. It allows edits, commands and other
 * tool servers unless told otherwise and has no mode that asks, so Roo adds a
 * plugin to its inline configuration (opencode-plugin.ts).
 *
 * The same for each message of a session: it is part of what decides whether
 * a running agent can be used again.
 */
export function openCodeAsking(input: {
  env: Record<string, string> | undefined
  rooDir: string
  sessionKey: string
  servers: string[]
  isOpenCode: boolean
}): OpenCodeAsking {
  const { env, rooDir, sessionKey, servers, isOpenCode } = input
  const id = createHash('sha256').update(sessionKey).digest('hex').slice(0, 32)
  const content = env?.[OPENCODE_CONFIG_CONTENT_ENV]
  const errors: ParseError[] = []
  const config: unknown = content
    ? parse(content, errors, { allowTrailingComma: true })
    : {}
  return {
    // Not in the plugin's folder, because OpenCode 2 loads a plugin again
    // when something changes there.
    ready: join(rooDir, 'agents', `${PLUGIN_FOLDER}-ready`, id),
    plugin: join(rooDir, 'agents', PLUGIN_FOLDER),
    // OpenCode says itself what is wrong with settings it cannot read.
    ...(errors.length === 0 && isRecord(config) ? { config } : {}),
    servers,
    isOpenCode,
  }
}

/**
 * Prepares one start of OpenCode. Each start gets a file name of its own that
 * the plugin has to write, so an earlier one cannot speak for a later one.
 */
export async function startOpenCodeAsking(
  asking: OpenCodeAsking,
  timeoutMs = READY_TIMEOUT_MS,
): Promise<AcpxAgentStart> {
  const ready = join(asking.ready, crypto.randomUUID())
  let isReady = false
  return {
    env: await pluginEnv(asking, ready),
    async ready(agentName, signal) {
      if (isReady || !(asking.isOpenCode || isOpenCodeName(agentName))) return
      if (!(await appears(ready, timeoutMs, signal))) {
        throw new Error(OPENCODE_CANNOT_ASK_MESSAGE)
      }
      isReady = true
      await rm(ready, { force: true })
    },
  }
}

/** Removes what earlier starts of the session left behind. */
export async function forgetOpenCodeStarts({
  ready,
}: OpenCodeAsking): Promise<void> {
  await rm(ready, { recursive: true, force: true })
}

async function pluginEnv(
  { plugin, config, servers }: OpenCodeAsking,
  ready: string,
): Promise<Record<string, string>> {
  if (!config) return {}
  await writePlugin(plugin)
  const options: OpenCodePluginOptions = {
    ready,
    own: ROO_MCP_SERVER_NAME,
    servers,
  }
  const others = Array.isArray(config.plugin) ? config.plugin : []
  return {
    [OPENCODE_CONFIG_CONTENT_ENV]: JSON.stringify({
      ...config,
      plugin: [...others, [pathToFileURL(plugin).href, options]],
    }),
  }
}

/** Both versions call themselves "OpenCode" in the ACP handshake. */
function isOpenCodeName(name = ''): boolean {
  return /^open\s?code/i.test(name.trim())
}

/** Whether the file is there in time; throws once `signal` aborts. */
async function appears(
  path: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (await exists(path)) return true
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
