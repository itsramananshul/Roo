/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  forgetOpenCodeStarts,
  OPENCODE_CANNOT_ASK_MESSAGE,
  openCodeAsking,
  startOpenCodeAsking,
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

function session(
  content?: string,
  servers: string[] = [],
  sessionKey = 'one',
  isOpenCode = true,
) {
  return openCodeAsking({
    env: content ? { OPENCODE_CONFIG_CONTENT: content } : {},
    rooDir,
    sessionKey,
    servers,
    isOpenCode,
  })
}

/** One start of OpenCode; it does not wait long for the plugin. */
function asking(...input: Parameters<typeof session>) {
  return startOpenCodeAsking(session(...input), 0)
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

describe('starting OpenCode so that it asks', () => {
  it("adds Roo's plugin and keeps the rest of the settings", async () => {
    const { env } = await asking(
      '{ /* mine */ "plugin": ["theirs"], "permission": {"bash": "allow"}, }',
    )
    const { plugin, ...rest } = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '')
    expect(rest).toEqual({ permission: { bash: 'allow' } })
    expect(plugin).toHaveLength(2)
    expect(plugin[0]).toBe('theirs')
  })

  it('needs the same for a session each time, so its agent is kept', () => {
    expect(session()).toEqual(session())
    expect(session(undefined, [], 'two').ready).not.toBe(session().ready)
  })

  it('leaves settings alone that OpenCode cannot read', async () => {
    const { env, ready } = await asking('{ "permission": ')
    expect(env).toEqual({})
    await expect(ready()).rejects.toThrow(OPENCODE_CANNOT_ASK_MESSAGE)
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

  it('is ready once the plugin has run, also when it was late', async () => {
    const one = await asking()
    const { plugin, options } = await pluginOf(one.env.OPENCODE_CONFIG_CONTENT)
    const hooks = await plugin.server({}, options)
    await expect(one.ready()).rejects.toThrow(OPENCODE_CANNOT_ASK_MESSAGE)
    await hooks.config({})
    await one.ready()
    await one.ready()
    const two = await asking()
    await start2(two.env.OPENCODE_CONFIG_CONTENT)
    await two.ready()
  })

  it('does not take one start for another', async () => {
    const [earlier, later] = [await asking(), await asking()]
    await start2(earlier.env.OPENCODE_CONFIG_CONTENT)
    await expect(later.ready()).rejects.toThrow(OPENCODE_CANNOT_ASK_MESSAGE)
    await earlier.ready()
  })

  it('leaves no files of earlier starts behind', async () => {
    const mine = session()
    const [used, unused] = [await asking(), await asking()]
    await start2(used.env.OPENCODE_CONFIG_CONTENT)
    await start2(unused.env.OPENCODE_CONFIG_CONTENT)
    expect(readdirSync(mine.ready)).toHaveLength(2)
    await used.ready()
    expect(readdirSync(mine.ready)).toHaveLength(1)
    await forgetOpenCodeStarts(mine)
    expect(existsSync(mine.ready)).toBe(false)
  })

  it('goes by the name an unknown agent gives itself', async () => {
    const { env, ready } = await asking(undefined, [], 'one', false)
    expect(env.OPENCODE_CONFIG_CONTENT).toContain('opencode-asking')
    await ready('Goose')
    await ready()
    await expect(ready('OpenCode')).rejects.toThrow(OPENCODE_CANNOT_ASK_MESSAGE)
  })

  it('stops waiting when the user stops', async () => {
    const { ready } = await startOpenCodeAsking(session())
    await expect(ready('', AbortSignal.timeout(50))).rejects.toThrow('aborted')
  })
})

/** The command OpenCode 1 gets to see and to run. */
async function sent(command: string, shell?: string): Promise<string> {
  const { env } = await asking()
  const { plugin, options } = await pluginOf(env.OPENCODE_CONFIG_CONTENT)
  const hooks = await plugin.server({}, options)
  await hooks.config({ shell })
  const args = { command }
  await hooks['tool.execute.before']({ tool: 'bash' }, { args })
  return args.command
}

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

  it.each<[string, { gone?: boolean; unclear?: 'throws' | 'fails' }]>([
    ['with the reason', {}],
    ['also when that way is gone', { gone: true }],
    ['also when OpenCode cannot say what it is', { unclear: 'fails' }],
    ['also when asking OpenCode that throws', { unclear: 'throws' }],
  ])('refuses what a sub-agent asks, %s', async (_name, { gone, unclear }) => {
    const { env } = await asking()
    const { plugin, options } = await pluginOf(env.OPENCODE_CONFIG_CONTENT)
    const refused: unknown[] = []
    const { event } = await plugin.server(
      {
        client: {
          session: {
            get: async ({ path }: { path: { id: string } }) => {
              if (path.id === 'main') return { data: {} }
              if (unclear === 'throws') throw new Error('gone')
              if (unclear) return { error: 'not found' }
              return { data: { parentID: 'main' } }
            },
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
              message: expect.stringContaining(
                unclear ? 'not clear' : 'from a sub-agent',
              ),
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

  it.each<[OpenCodeSettings['permission'], string]>([
    [{ 'roo_*': 'allow', 'roo_x_*': { 'a *': 'allow' } }, 'ask'],
    [{ 'roo_*': 'allow', roo_x_send: 'allow' }, 'ask'],
    [{ '*': 'allow', '*_send': 'allow' }, 'ask'],
    [{ '*': 'allow', 'roo*send': 'allow' }, 'ask'],
    [{ '*': 'allow', roo_x_send: 'deny' }, 'deny'],
    [{ '*': 'allow', '*_send': 'deny' }, 'deny'],
    [{ '*': 'allow', 'r?o*send': 'deny' }, 'deny'],
  ])(
    "reads every rule for a server named like Roo's: %j",
    async (permission, expected) => {
      const now = await settled({ permission }, ['roo x'])
      expect(decide1(now, 'roo_x_send')).toBe(expected)
      expect(decide1(now, 'roo_click')).toBe('allow')
    },
  )

  it('keeps a "deny" for Roo\'s own tools in any spelling', async () => {
    const now = await settled({
      permission: { '*': 'allow', 'r*click': 'deny', '*_send': 'deny' },
    })
    expect(decide1(now, 'roo_click')).toBe('deny')
    expect(decide1(now, 'roo_send')).toBe('deny')
    expect(decide1(now, 'roo_navigate')).toBe('allow')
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
    expect(await sent(command)).toBe(changed ? `true; ${command}` : command)
  })

  it.each([
    'param($x) Remove-Item $x',
    '[CmdletBinding()] Param ($x) Remove-Item $x',
    'using namespace System.IO\n[File]::Delete("a")',
  ])('refuses %p, which has to come first', async (command) => {
    await expect(sent(command)).rejects.toThrow('Not run')
  })

  describe('on Windows', () => {
    const { platform } = process
    const { SHELL, PATH } = process.env
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' })
      delete process.env.SHELL
      process.env.PATH = join(rooDir, 'bin')
      mkdirSync(process.env.PATH, { recursive: true })
    })
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: platform })
      Object.assign(process.env, { SHELL, PATH })
    })

    it('refuses in cmd.exe what it cannot make OpenCode see', async () => {
      const cmd = 'C:\\Windows\\System32\\cmd.exe'
      await expect(sent('> notes.txt', cmd)).rejects.toThrow('Not run')
      expect(await sent('del notes.txt', cmd)).toBe('del notes.txt')
      // Without PowerShell, OpenCode takes cmd.exe by itself.
      await expect(sent('> notes.txt')).rejects.toThrow('Not run')
    })

    it('puts a program in front in the other shells', async () => {
      const seen = 'echo ""; > notes.txt'
      expect(await sent('> notes.txt', 'pwsh')).toBe(seen)
      expect(await sent('> notes.txt', 'C:\\Git\\bin\\bash.exe')).toBe(seen)
    })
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
  it('asks before a script sends something to a website', async () => {
    const { env } = await asking()
    const decide = await start2(env.OPENCODE_CONFIG_CONTENT)
    const fetching = (metadata?: Record<string, unknown>) =>
      decide('webfetch', 'allow', metadata)
    for (const method of ['POST', 'PUT', 'DELETE', 'delete', 'ODD', '', 1]) {
      expect(fetching({ method, url: 'https://a.example' })).toBe('ask')
    }
    for (const method of ['GET', 'HEAD', 'get']) {
      expect(fetching({ method, url: 'https://a.example' })).toBe('allow')
    }
    // Its own tool for reading a page names none.
    expect(fetching({ url: 'https://a.example' })).toBe('allow')
    expect(decide('webfetch', 'deny', { method: 'POST' })).toBe('deny')
  })

  it('asks before a program is kept to run later by itself', async () => {
    const { env } = await asking()
    const decide = await start2(env.OPENCODE_CONFIG_CONTENT)
    for (const action of ['execute', 'webfetch', 'read', 'roo_click']) {
      const later = { automation: 'nightly', unattended: true }
      expect(decide(action, 'allow', later)).toBe('ask')
      expect(decide(action, 'allow', {})).toBe('allow')
    }
  })
})
