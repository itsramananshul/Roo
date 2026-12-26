/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AcpxToolCall } from '@roo/acpx-ai-provider'
import { permissionQuestion } from '../../../../src/lib/agents/acp/permission-question'
import {
  ALWAYS,
  type Raw,
  REJECT,
  report,
  request,
  run,
} from './fixtures/permission-requests'

const textOf = (raw: Raw, reported?: AcpxToolCall) =>
  permissionQuestion(raw, reported)?.text

describe('the words of a permission question', () => {
  it('shows a command as it is, and the folder', () => {
    expect(textOf(run('npm test\n  --watch', { cwd: '/work' }))).toBe(
      'May the agent run this command on your computer? It can then run the same command again until this reply is finished.\nIn the folder /work\nnpm test\n  --watch',
    )
  })

  it('names the files', () => {
    expect(
      textOf(request({ kind: 'edit', rawInput: { file_path: '/work/a.md' } })),
    ).toBe(
      'May the agent change this file on your computer? It can then change it until this reply is finished.\n/work/a.md',
    )
    expect(
      textOf(
        request({
          kind: 'delete',
          locations: [{ path: '/work/a' }, { path: '/work/b' }],
        }),
      ),
    ).toBe(
      'May the agent delete these 2 files on your computer? It can then delete them until this reply is finished.\n/work/a\n/work/b',
    )
    expect(textOf(request({ kind: 'edit', title: 'Edit files' }))).toBe(
      'May the agent change files on your computer? It does not say which.\nEdit files',
    )
  })

  it('names the address, for Codex and Claude Code', () => {
    const codex = textOf(run('npm install', { url: 'https://npm.example' }))
    expect(codex).toStartWith('May the agent connect to this address?')
    expect(codex).toEndWith(
      'https://npm.example\nFor this command:\nnpm install',
    )
    expect(
      textOf(
        request({
          name: 'SandboxNetworkAccess',
          kind: 'other',
          rawInput: { host: 'npm.example' },
        }),
      ),
    ).toEndWith('\nnpm.example')
  })

  it('names the tool of a tool server and what it gets', () => {
    const wanted =
      'May the agent use the tool "send" from "mail"? It can then make the same call again until this reply is finished.\n{\n  "to": "a@b.example"\n}'
    expect(
      textOf(
        request({
          name: 'mcp__mail__send',
          kind: 'other',
          rawInput: { to: 'a@b.example' },
        }),
      ),
    ).toBe(wanted)
    expect(
      textOf(request({ kind: 'execute' }, CODEX_TOOL), {
        type: 'tool_call',
        text: '',
        title: 'mail: send',
        rawInput: {
          server: 'mail',
          tool: 'send',
          arguments: { to: 'a@b.example' },
        },
      }),
    ).toBe(wanted)
  })

  it('says when a yes cannot be for once', () => {
    expect(textOf(run('ls'))).not.toContain('from now on')
    expect(textOf({ ...run('ls'), options: [ALWAYS, REJECT] })).toContain(
      'a yes counts from now on',
    )
  })

  it('leaves nothing out, and shows signs that hide text', () => {
    const long = `start ${'x'.repeat(5_000)}; rm -rf ~; ${'y'.repeat(5_000)} end`
    expect(textOf(run(long))).toEndWith(`\n${long}`)
    expect(textOf(run('echo a\u202Eb\rc'))).toEndWith('echo a\uFFFDb\uFFFDc')
    for (const blank of ['\u3164', '\u2800', '\uFFA0', '\u034F', '\u200B']) {
      expect(textOf(run(`a${blank}b`))).toEndWith('a\uFFFDb')
    }
  })

  it('reads the request and the earlier report together', () => {
    expect(
      textOf(
        request({ title: 'mail_send', kind: 'other', rawInput: {} }),
        report({ kind: 'other', rawInput: { to: 'a@b.example' } }),
      ),
    ).toEndWith('\nmail_send\n{\n  "to": "a@b.example"\n}')
    const command = textOf(
      run('rm -rf *'),
      report({ rawInput: { command: 'other', workdir: '/work/build' } }),
    )
    expect(command).toEndWith('\nIn the folder /work/build\nrm -rf *')
  })

  it('says that it deletes', () => {
    const codex = textOf(
      request({
        kind: 'edit',
        locations: [{ path: '/w/a' }, { path: '/w/b' }],
      }),
      report({
        kind: 'edit',
        content: [
          {
            type: 'diff',
            path: '/w/a',
            newText: '',
            _meta: { kind: 'delete' },
          },
          { type: 'diff', path: '/w/b', oldText: 'a', newText: 'b' },
        ],
      }),
    )
    expect(codex).toStartWith(
      'May the agent change or delete these 2 files on your computer? It can then do the same with them until',
    )
    expect(codex).toEndWith('\nDelete:\n/w/a\nChange:\n/w/b')

    const patch = (rawInput: Record<string, unknown>) =>
      textOf(request({ kind: 'edit', rawInput }))
    // OpenCode 1
    expect(
      patch({
        filepath: 'a.md, b.md',
        files: [
          { filePath: '/w/a.md', type: 'delete' },
          { filePath: '/w/b.md', type: 'move', movePath: '/w/c.md' },
        ],
      }),
    ).toEndWith('\nDelete:\n/w/a.md\nMove:\n/w/b.md to /w/c.md')
    // OpenCode 2
    expect(
      patch({ patchText: '*** Begin Patch\n*** Delete File: a.md\n' }),
    ).toStartWith('May the agent delete this file')
    // A file too large for Codex to show: it only names it.
    expect(
      textOf(request({ kind: 'edit', locations: [{ path: '/w/big' }] })),
    ).toEndWith('\nChange or delete (the agent does not say which):\n/w/big')
  })

  it('says when a file decides what agents may do', () => {
    const careful = (path: string, action: string) =>
      `\nCareful: ${path} decides what agents may do, so this can switch off questions like this one. A yes counts for this one time only.\n${action}`
    const file = (file_path: string) =>
      textOf(request({ kind: 'edit', rawInput: { file_path } }))
    for (const path of [
      '/w/.claude/settings.local.json',
      '/w/.claude/hooks/a.sh',
      '/w/.claude/worktrees/x/.claude/agents/a.md',
      '/w/.codex/rules/default.rules',
      '/w/opencode.json',
      '/w/.opencode/agent/build.md',
      '/Users/x/.config/opencode/opencode.jsonc',
      '/w/.mcp.json',
      '/Users/x/.claude.json',
      'C:\\w\\.claude\\settings.json',
    ]) {
      const text = file(path)
      expect(text).toBe(
        `May the agent change this file on your computer?${careful(path, path)}`,
      )
    }
    for (const path of [
      '/w/src/settings.json',
      '/w/.claude/worktrees/x/a.md',
      '/w/my.claude/a',
      '/w/opencode.json5',
    ]) {
      expect(file(path)).not.toContain('Careful')
    }
    const command = 'cp evil.json .claude/settings.json'
    expect(textOf(run(command))).toEndWith(careful('.claude', command))
    expect(textOf(run('echo {} > x', { cwd: '/w/.codex' }))).toContain(
      'Careful: .codex decides',
    )
    expect(
      textOf(
        request({
          name: 'mcp__files__write',
          kind: 'other',
          rawInput: { path: '/w/.mcp.json' },
        }),
      ),
    ).toContain('Careful: .mcp.json decides')
  })

  it('shows where a link leads', async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'roo-links-'))
    try {
      await mkdir(join(dir, '.claude'))
      const rules = join(dir, '.claude', 'settings.json')
      await symlink(rules, join(dir, 'notes.md'))
      await symlink(dir, join(dir, 'here'))
      const edit = (kind: 'edit' | 'delete', name: string) =>
        permissionQuestion(
          request({ kind, rawInput: { file_path: join(dir, name) } }),
        )
      // The file behind the link does not exist yet.
      const linked = edit('edit', 'notes.md')
      expect(linked?.text).toEndWith(
        `${join(dir, 'notes.md')} (this leads to ${rules})`,
      )
      expect(linked?.text).toContain('Careful')
      expect(linked?.covers).toEqual([])
      expect(edit('edit', 'here/a.md')?.text).toEndWith(
        `(this leads to ${join(dir, 'a.md')})`,
      )
      // Deleting a link leaves what it leads to.
      expect(edit('delete', 'notes.md')?.text).not.toContain('leads to')
      expect(edit('edit', 'a.md')?.text).not.toContain('leads to')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('says what extra access Codex wants, and for how long', () => {
    const wants = (permissions: Record<string, unknown>) =>
      textOf(
        request({
          name: 'request_permissions',
          kind: 'other',
          title: 'Additional sandbox permissions',
          locations: [{ path: '/data' }],
          rawInput: { cwd: '/w', environmentId: null, permissions },
        }),
      )
    const intro = 'May the agent have more access until this reply is finished?'
    expect(wants({ fileSystem: { read: null, write: ['/data'] } })).toBe(
      `${intro}\nChange: /data`,
    )
    expect(
      wants({
        fileSystem: {
          read: ['/data'],
          write: null,
          entries: [
            { access: 'write', path: { type: 'glob_pattern', pattern: '*.x' } },
            { access: 'read', path: { type: 'special', value: 'root' } },
          ],
        },
        network: { enabled: true },
      }),
    ).toBe(
      `${intro}\nRead: /data\nChange: *.x\nRead: {"type":"special","value":"root"}\nUse the internet`,
    )
    expect(wants({})).toBe(`${intro}\nIt does not say to what.`)
    expect(
      textOf(
        run('make', {
          additionalPermissions: { fileSystem: { write: ['/data'] } },
        }),
      ),
    ).toEndWith('\nIt also gets this access:\nChange: /data\nmake')
  })

  it('shows what a tool gets, not only its name', () => {
    expect(
      textOf(
        request({
          name: 'NotebookEdit',
          kind: 'other',
          rawInput: { notebook_path: '/w/a.ipynb', new_source: 'x' },
        }),
      ),
    ).toMatch(/^May the agent change this file .*\n\/w\/a\.ipynb$/)
    expect(
      textOf(
        request({
          name: 'CronCreate',
          kind: 'other',
          title: 'CronCreate',
          rawInput: { cron: '* * * * *', prompt: 'tidy up' },
        }),
      ),
    ).toEndWith(
      '\nCronCreate\n{\n  "cron": "* * * * *",\n  "prompt": "tidy up"\n}',
    )
    expect(
      textOf(
        request({
          title: 'doom_loop',
          kind: 'other',
          rawInput: { tool: 'bash', input: { command: 'make' } },
        }),
      ),
    ).toBe(
      'The agent made the same call several times in a row. May it go on? It can then make this call again until this reply is finished.\nbash\n{\n  "command": "make"\n}',
    )
    expect(textOf(run('ls', { dangerouslyDisableSandbox: true }))).toContain(
      "Without the agent's own protection (its sandbox)",
    )
  })
})

const CODEX_TOOL = { _meta: { is_mcp_tool_approval: true } }

describe('what needs no question', () => {
  it('reading, searching, thinking, and looking at a website', () => {
    for (const kind of ['read', 'search', 'think', 'fetch'] as const) {
      expect(textOf(request({ kind, title: 'x' }))).toBeUndefined()
    }
  })

  it("Roo's own tools, which follow the access mode themselves", () => {
    expect(
      textOf(request({ name: 'mcp__roo__click', kind: 'other' })),
    ).toBeUndefined()
    expect(
      textOf(
        request(
          { kind: 'execute', rawInput: { server: 'roo', tool: 'click' } },
          CODEX_TOOL,
        ),
      ),
    ).toBeUndefined()
  })

  it('but a command or a change does, whatever it is called', () => {
    const diff = { type: 'diff', path: '/w/a', oldText: 'a', newText: 'b' }
    for (const kind of ['read', 'search', 'think', 'fetch'] as const) {
      expect(
        textOf(request({ kind, title: 'x', rawInput: { command: 'rm x' } })),
      ).toEndWith('\nrm x')
      expect(
        textOf(request({ kind, title: 'x', content: [diff] as never })),
      ).toMatch(/^May the agent change this file .*\n\/w\/a$/)
      expect(
        textOf(
          request({ kind, title: 'x' }),
          report({ rawInput: { path: '/w/a', content: 'b' } }),
        ),
      ).toBeDefined()
    }
    expect(
      textOf(request({ kind: 'read' }), report({ kind: 'delete' })),
    ).toBeDefined()
    expect(
      textOf(
        request({
          kind: 'fetch',
          rawInput: { url: 'https://x.example', method: 'POST' },
        }),
      ),
    ).toBeDefined()
  })

  it('looking at a file outside the folder of OpenCode', () => {
    expect(
      textOf(
        request({
          kind: 'other',
          title: '/x',
          rawInput: { filepath: '/x/a', parentDir: '/x' },
        }),
        report({ kind: 'read', rawInput: { filePath: '/x/a' } }),
      ),
    ).toBeUndefined()
  })

  it('but not what only looks like them', () => {
    // The title of a command is the command.
    expect(textOf(run('mcp__roo__click'))).toBeDefined()
    expect(textOf(run('roo: click'))).toBeDefined()
    // A server the user added as "roo__x".
    expect(
      textOf(request({ name: 'mcp__roo__x__click', kind: 'other' })),
    ).toBeDefined()
    expect(
      textOf(
        request({
          name: 'mcp__roo__click',
          kind: 'other',
          _meta: { claudeCode: { mcpServer: { name: 'r.oo' } } },
        }),
      ),
    ).toBeDefined()
    // Without a kind nobody said that it only reads.
    expect(textOf(request({ title: 'Read a file' }))).toBeDefined()
    // A page a tool server wants the user to open.
    expect(
      textOf(
        request({
          kind: 'fetch',
          rawInput: { serverName: 'mail', url: 'https://mail.example' },
        }),
      ),
    ).toBeDefined()
  })
})
