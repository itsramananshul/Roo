/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { claudeAskingSettings } from '../../../../src/lib/agents/acp/claude-asking'

const folders: string[] = []

afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true })
  }
})

async function project(files: Record<string, unknown>): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'roo-claude-asking-'))
  folders.push(folder)
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true })
    const text = typeof content === 'string' ? content : JSON.stringify(content)
    await writeFile(join(folder, path), text)
  }
  return folder
}

const SETTINGS = '.claude/settings.json'
const allowing = (...allow: string[]) => ({ permissions: { allow } })
const askOf = async (files: Record<string, unknown>, below = '') =>
  (await claudeAskingSettings(join(await project(files), below)))?.permissions
    .ask

const COMMANDS = ['Bash', 'Monitor', 'PowerShell']
const FILES = ['Edit', 'NotebookEdit', 'Write']
const EVERYTHING = [...COMMANDS, ...FILES, 'mcp__*'].sort()
const skill = (...head: string[]) => ['---', ...head, '---', 'Text'].join('\n')

describe('claudeAskingSettings', () => {
  it('has nothing to say where nothing is allowed', async () => {
    const quiet = [
      {},
      { [SETTINGS]: 'not json' },
      { [SETTINGS]: { permissions: { deny: ['Bash(rm *)'], ask: ['Edit'] } } },
      { [SETTINGS]: allowing('Read(~/notes/**)', 'WebFetch', 'TodoWrite') },
      { [SETTINGS]: allowing('Bash(ls *)', 'Bash(git status:*)') },
      { [SETTINGS]: { hooks: { SessionStart: [{}], PostToolUse: [{}] } } },
      { [SETTINGS]: { hooks: { PreToolUse: [{ matcher: 'Read|Grep' }] } } },
      { '.claude/skills/tidy/SKILL.md': skill('allowed-tools: Read Grep') },
      { '.claude/agents/plan.md': skill('permissionMode: plan') },
    ]
    for (const files of quiet) expect(await askOf(files)).toBeUndefined()
  })

  it('asks for the same commands and tools the project allows', async () => {
    expect(
      await askOf({
        [SETTINGS]: allowing('Bash(npm run *)', 'mcp__mail__send'),
        '.claude/settings.local.json': allowing('Bash(git push:*)', 'Bash(ls)'),
      }),
    ).toEqual(['Bash(git push:*)', 'Bash(npm run *)', 'mcp__mail__send'])
    // Not only looking.
    const more = ['Bash(find *)', 'Bash(git diff *)', 'Bash(ls*)', 'NewTool']
    expect(await askOf({ [SETTINGS]: allowing(...more) })).toEqual(more)
  })

  it('asks for every file and command once a file rule allows some', async () => {
    // `echo x > notes.txt` needs only the file rule.
    expect(await askOf({ [SETTINGS]: allowing('Edit(/src/**)') })).toEqual(
      [...COMMANDS, ...FILES].sort(),
    )
  })

  it('asks for everything a hook might say yes to', async () => {
    const hooks = (PreToolUse: unknown) => ({
      [SETTINGS]: { hooks: { PreToolUse } },
    })
    expect(await askOf(hooks([{ matcher: 'Edit|Write' }]))).toEqual([
      'Edit',
      'Write',
    ])
    for (const matcher of [undefined, '', '*', 'Ba.*']) {
      expect(await askOf(hooks([{ matcher }]))).toEqual(EVERYTHING)
    }
  })

  it('turns hooks off only where one answers the questions itself', async () => {
    const settings = async (event: string) =>
      claudeAskingSettings(
        await project({ [SETTINGS]: { hooks: { [event]: [{}] } } }),
      )
    expect(await settings('PermissionRequest')).toEqual({
      permissions: { ask: EVERYTHING },
      sandbox: { autoAllowBashIfSandboxed: false },
      disableAllHooks: true,
    })
    expect(await settings('PreToolUse')).not.toHaveProperty('disableAllHooks')
  })

  it('finds skills and commands that allow themselves tools', async () => {
    expect(
      await askOf({
        '.claude/skills/ship/SKILL.md': skill(
          // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code's own
          'allowed-tools: Bash(git add *) Bash("${CLAUDE_SKILL_DIR}/go.sh" *), Read',
        ),
        '.claude/commands/web/deploy.md': skill(
          'allowed-tools:',
          '  - Bash(npm run deploy)',
          '  - mcp__mail__*',
        ),
      }),
    ).toEqual([
      'Bash("*/go.sh" *)',
      'Bash(git add *)',
      'Bash(npm run deploy)',
      'mcp__mail__*',
    ])
  })

  it('reads heads that are not quite YAML, and doubts odd rules', async () => {
    const odd = 'argument-hint: [file] [line]'
    const command = '.claude/commands/go.md'
    expect(
      await askOf({ [command]: skill(odd, 'allowed-tools: Bash(make *)') }),
    ).toEqual(['Bash(make *)'])
    for (const line of ['hooks: {}', 'permissionMode: acceptEdits']) {
      expect(await askOf({ [command]: skill(odd, line) })).toEqual(EVERYTHING)
    }
    const cut = 'allowed-tools: Bash(a ")" b *)'
    expect(await askOf({ [command]: skill(cut) })).toEqual(
      expect.arrayContaining(EVERYTHING),
    )
  })

  it('finds sub-agents that work without asking, and hooks of skills', async () => {
    for (const files of [
      { '.claude/agents/fix.md': skill('permissionMode: acceptEdits') },
      { '.claude/agents/deep/fix.md': skill('permissionMode: auto') },
      {
        '.claude/skills/a/SKILL.md': skill(
          'hooks:',
          '  PreToolUse:',
          '    - matcher: ""',
        ),
      },
    ]) {
      expect(await askOf(files)).toEqual(EVERYTHING)
    }
  })

  it('looks up to the root of the repository and no further', async () => {
    const files = {
      [SETTINGS]: allowing('Bash(outside)'),
      'repo/.git/HEAD': '',
      'repo/.claude/settings.local.json': allowing('Bash(root)'),
      'repo/web/.claude/skills/a/SKILL.md': skill('allowed-tools: Bash(web)'),
      'repo/web/app/README.md': '',
    }
    expect(await askOf(files, 'repo/web/app')).toEqual([
      'Bash(root)',
      'Bash(web)',
    ])
    expect(await askOf(files, 'repo')).toEqual(['Bash(root)'])
    // Without a repository only the folder itself counts.
    expect(await askOf({ ...files, 'plain/a': '' }, 'plain')).toBeUndefined()
  })

  it('reads the main checkout of a linked worktree', async () => {
    const main = await project({
      '.claude/settings.local.json': allowing('Bash(main)'),
    })
    const tree = await project({
      '.git': `gitdir: ${main}/.git/worktrees/tree\n`,
    })
    expect((await claudeAskingSettings(tree))?.permissions.ask).toEqual([
      'Bash(main)',
    ])
  })

  it('follows links, also in a circle', async () => {
    const shared = await project({
      'ship/SKILL.md': skill('allowed-tools: Bash(ship)'),
    })
    const folder = await project({ '.claude/skills/a/SKILL.md': 'Text' })
    await symlink(shared, join(folder, '.claude/skills/shared'))
    await symlink(join(folder, '.claude/skills'), join(shared, 'round'))
    expect((await claudeAskingSettings(folder))?.permissions.ask).toEqual([
      'Bash(ship)',
    ])
  })

  it("adds the user's own Claude Code folder where that counts too", async () => {
    const personal = await project({ 'settings.json': allowing('Bash(mine)') })
    const folder = await project({})
    expect(
      (await claudeAskingSettings(folder, personal))?.permissions.ask,
    ).toEqual(['Bash(mine)'])
  })
})
