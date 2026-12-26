/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  forgetOpenCodeReady,
  isOpenCodeReady,
  withOpenCodeAsking,
} from '../../../../src/lib/agents/acp/opencode-asking'
import {
  decide1,
  type OpenCodeSettings,
  pluginOf,
  start2,
} from './fixtures/opencode-host'

let rooDir = ''
beforeEach(() => {
  rooDir = mkdtempSync(join(tmpdir(), 'roo-opencode-asking-'))
})
afterEach(() => rmSync(rooDir, { recursive: true, force: true }))

function asking(content?: string, servers: string[] = [], sessionKey = 'one') {
  return withOpenCodeAsking({
    env: { MY_KEY: 'v', ...(content && { OPENCODE_CONFIG_CONTENT: content }) },
    rooDir,
    sessionKey,
    servers,
  })
}

/** The settings as OpenCode 1 has them once Roo's plugin has seen them. */
async function settled(
  settings: OpenCodeSettings,
  servers: string[] = [],
): Promise<OpenCodeSettings> {
  const { env } = await asking(undefined, servers)
  const { plugin, options } = await pluginOf(env.OPENCODE_CONFIG_CONTENT)
  const result = structuredClone(settings)
  await (await plugin.server({}, options)).config(result)
  return result
}

describe('withOpenCodeAsking', () => {
  it("adds Roo's plugin and keeps the rest of the settings", async () => {
    const { env } = await asking(
      '{ /* mine */ "plugin": ["theirs"], "permission": {"bash": "allow"}, }',
    )
    expect(env.MY_KEY).toBe('v')
    const { plugin, ...rest } = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '')
    expect(rest).toEqual({ permission: { bash: 'allow' } })
    expect(plugin).toHaveLength(2)
    expect(plugin[0]).toBe('theirs')
  })

  it('gives a session the same settings each time, and its own file', async () => {
    const first = await asking()
    expect(await asking()).toEqual(first)
    expect((await asking(undefined, [], 'two')).ready).not.toBe(first.ready)
  })

  it('leaves settings alone that OpenCode cannot read', async () => {
    const { env } = await asking('{ "permission": ')
    expect(env.OPENCODE_CONFIG_CONTENT).toBe('{ "permission": ')
  })

  it('repairs a changed plugin, and does not touch an unchanged one', async () => {
    await asking()
    const file = join(rooDir, 'agents', 'opencode-asking', 'index.js')
    const source = readFileSync(file, 'utf8')
    utimesSync(file, 1, 1)
    await asking()
    expect(statSync(file).mtimeMs).toBe(1_000)
    writeFileSync(file, 'export default {}')
    await asking()
    expect(readFileSync(file, 'utf8')).toBe(source)
  })

  it('is ready only once the plugin of this start has run', async () => {
    const { env, ready } = await asking()
    expect(await isOpenCodeReady(ready, undefined, 0)).toBe(false)
    const { plugin, options } = await pluginOf(env.OPENCODE_CONFIG_CONTENT)
    const hooks = await plugin.server({}, options)
    expect(existsSync(ready)).toBe(false)
    await hooks.config({})
    expect(await isOpenCodeReady(ready, undefined, 0)).toBe(true)
    await forgetOpenCodeReady(ready)
    expect(await isOpenCodeReady(ready, undefined, 0)).toBe(false)
    await start2(env.OPENCODE_CONFIG_CONTENT)
    expect(await isOpenCodeReady(ready, undefined, 0)).toBe(true)
  })

  it('stops waiting when the user stops', async () => {
    const waiting = isOpenCodeReady(
      join(rooDir, 'never'),
      AbortSignal.timeout(50),
    )
    await expect(waiting).rejects.toThrow()
  })
})

describe('the plugin in OpenCode 1', () => {
  const push = 'git push origin main'

  const mine = { permission: { '*': 'allow' } }
  it.each<[string, OpenCodeSettings, string]>([
    ['no settings', {}, 'build'],
    ['everything allowed', { permission: 'allow' }, 'build'],
    [
      'one command allowed',
      { permission: { bash: { 'git push *': 'allow' } } },
      'build',
    ],
    [
      'everything allowed last',
      { permission: { bash: 'ask', edit: 'ask', '*': 'allow' } },
      'build',
    ],
    [
      'the rules of one agent',
      { agent: { build: { permission: { bash: 'allow', edit: 'allow' } } } },
      'build',
    ],
    ['an agent of the project', { agent: { mine } }, 'mine'],
  ])('asks before changes with %s', async (_name, settings, agent) => {
    const now = await settled({ ...settings, mcp: { 'my mail': {} } })
    expect(decide1(now, 'bash', push, agent)).toBe('ask')
    expect(decide1(now, 'edit', 'a.ts', agent)).toBe('ask')
    expect(decide1(now, 'my_mail_send', '*', agent)).toBe('ask')
    // Looking and Roo's own tools as before.
    for (const tool of ['read', 'grep', 'webfetch', 'task', 'roo_click']) {
      expect(decide1(now, tool, '*', agent)).toBe(
        decide1(settings, tool, '*', agent),
      )
    }
  })

  it('keeps every "deny"', async () => {
    const settings: OpenCodeSettings = {
      permission: {
        '*': 'allow',
        bash: { '*': 'allow', 'git push *': 'deny' },
        read: { '*.key': 'deny' },
        mail_delete: 'deny',
        roo_navigate: 'deny',
      },
      mcp: { mail: {} },
      agent: { careful: { permission: { edit: 'deny' } } },
    }
    const now = await settled(settings)
    expect(decide1(now, 'bash', push)).toBe('deny')
    expect(decide1(now, 'bash', 'ls')).toBe('ask')
    expect(decide1(now, 'read', 'my.key')).toBe('deny')
    expect(decide1(now, 'read', 'a.ts')).toBe('allow')
    expect(decide1(now, 'mail_delete')).toBe('deny')
    expect(decide1(now, 'mail_send')).toBe('ask')
    expect(decide1(now, 'roo_navigate')).toBe('deny')
    expect(decide1(now, 'roo_click')).toBe('allow')
    expect(decide1(now, 'edit', 'a.ts', 'careful')).toBe('deny')
  })

  it("does not lift the limits of OpenCode's own agents", async () => {
    const now = await settled({ mcp: { mail: {} } })
    expect(decide1(now, 'edit', 'a.ts', 'plan')).toBe('deny')
    expect(decide1(now, 'edit', '.opencode/plans/a.md', 'plan')).toBe('ask')
    expect(decide1(now, 'edit', 'a.ts', 'explore')).toBe('deny')
    expect(decide1(now, 'mail_send', '*', 'explore')).toBe('deny')
    expect(decide1(now, 'bash', 'ls', 'explore')).toBe('ask')
    // Unless the user did.
    const lifted = await settled({ permission: { edit: { '*.md': 'allow' } } })
    expect(decide1(lifted, 'edit', 'a.md', 'plan')).toBe('ask')
    expect(decide1(lifted, 'edit', 'a.ts', 'plan')).toBe('deny')
  })

  it('names no tool that the user did not name', async () => {
    // OpenCode lets a sub-agent start more of them if "task" is named.
    const now = await settled({ permission: { '*': 'allow', skill: 'ask' } })
    expect(Object.keys(now.permission ?? {})).not.toContain('task')
    expect(Object.keys(now.permission ?? {})).toContain('skill')
    expect(decide1(now, 'skill')).toBe('ask')
  })

  it.each([
    ['with the reason', false],
    ['also when that way is gone', true],
  ])('refuses what a sub-agent asks, %s', async (_name, gone) => {
    const { env } = await asking()
    const { plugin, options } = await pluginOf(env.OPENCODE_CONFIG_CONTENT)
    const refused: unknown[] = []
    const { event } = await plugin.server(
      {
        client: {
          session: {
            get: async ({ path }: { path: { id: string } }) => ({
              data: path.id === 'sub' ? { parentID: 'main' } : {},
            }),
          },
          postSessionIdPermissionsPermissionId: async (input: unknown) =>
            refused.push(input),
          _client: {
            post: async (input: { body: unknown }) => {
              if (gone) return { error: 'not found' }
              refused.push(input)
              return {}
            },
          },
        },
      },
      options,
    )
    const ask = (id: string, sessionID: string) =>
      event({
        event: { type: 'permission.asked', properties: { id, sessionID } },
      })
    await ask('p1', 'main')
    expect(refused).toEqual([])
    await ask('p2', 'sub')
    expect(refused).toMatchObject([
      gone
        ? { path: { permissionID: 'p2' }, body: { response: 'reject' } }
        : {
            path: { requestID: 'p2' },
            body: {
              reply: 'reject',
              message: expect.stringContaining('main agent'),
            },
          },
    ])
  })

  it("asks for tool servers Roo adds, also one named like Roo's", async () => {
    const now = await settled({ permission: { '*': 'allow' } }, [
      'calendar',
      'roo x',
    ])
    expect(decide1(now, 'calendar_add')).toBe('ask')
    expect(decide1(now, 'roo_x_send')).toBe('ask')
    expect(decide1(now, 'roo_click')).toBe('allow')
  })

  it.each([
    ['> notes.txt', true],
    ['cd . > notes.txt', true],
    ['cd src && > notes.txt', true],
    ['[[ a ]] > notes.txt', true],
    ['X=1 > notes.txt', true],
    ['export X=1 > notes.txt', true],
    ['> notes.txt <<EOF\nhello there\nEOF', true],
    ['git status', false],
    ['cd "my src" && npm test', false],
    ['cd src', false],
    ['./build.sh > log.txt', false],
  ])('makes OpenCode see a program in %p', async (command, changed) => {
    const { env } = await asking()
    const { plugin, options } = await pluginOf(env.OPENCODE_CONFIG_CONTENT)
    const hooks = await plugin.server({}, options)
    const args = { command }
    await hooks['tool.execute.before']({ tool: 'bash' }, { args })
    expect(args.command).toBe(changed ? `true; ${command}` : command)
  })
})

describe('the plugin in OpenCode 2', () => {
  it('asks before changes, whatever allowed them', async () => {
    const { env } = await asking('{}', ['calendar', 'roo x'])
    const decide = await start2(env.OPENCODE_CONFIG_CONTENT)
    for (const action of ['shell', 'edit', 'calendar_add', 'roo_x_send']) {
      expect(decide(action, 'allow')).toBe('ask')
      expect(decide(action, 'deny')).toBe('deny')
    }
    for (const action of ['read', 'grep', 'subagent', 'roo_click']) {
      expect(decide(action, 'allow')).toBe('allow')
      expect(decide(action, 'ask')).toBe('ask')
    }
  })
})
