import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import { buildAgentFilesystemToolSet } from '../../src/agent/ai-sdk-agent'
import type { ResolvedAgentConfig } from '../../src/agent/types'
import { AskUserBroker } from '../../src/lib/ask-user/ask-user-broker'
import { CodeApproval } from '../../src/tools/compute/code-approval'

function agentConfig(
  overrides: Partial<ResolvedAgentConfig> = {},
): ResolvedAgentConfig {
  return {
    conversationId: crypto.randomUUID(),
    provider: LLM_PROVIDERS.OPENAI,
    model: 'test-model',
    ...overrides,
  }
}

describe('buildAgentFilesystemToolSet', () => {
  it('includes only generated-output read access when no workspace is selected', () => {
    const tools = buildAgentFilesystemToolSet(agentConfig())
    expect(Object.keys(tools)).toEqual(['filesystem_read'])
  })

  it('includes filesystem tools when a workspace is selected', () => {
    const tools = buildAgentFilesystemToolSet(
      agentConfig({ workingDir: '/tmp/roo-workspace' }),
    )
    expect(Object.keys(tools).sort()).toEqual([
      'filesystem_bash',
      'filesystem_edit',
      'filesystem_find',
      'filesystem_grep',
      'filesystem_ls',
      'filesystem_read',
      'filesystem_write',
    ])
  })

  it('withholds writes and shell in auto mode while keeping reads and search', () => {
    const tools = buildAgentFilesystemToolSet(
      agentConfig({
        accessMode: 'auto',
        workingDir: '/tmp/roo-workspace',
      }),
    )
    expect(Object.keys(tools).sort()).toEqual([
      'filesystem_find',
      'filesystem_grep',
      'filesystem_ls',
      'filesystem_read',
    ])
  })

  describe('the shell', () => {
    let dir: string
    let broker: AskUserBroker
    let approval: CodeApproval
    const mark = () => existsSync(join(dir, 'mark'))
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'roo-shell-'))
      broker = new AskUserBroker()
      approval = new CodeApproval({ broker })
    })
    afterEach(() => {
      approval.close()
      rmSync(dir, { recursive: true, force: true })
    })

    /** Starts `mkdir mark` through the tool the agent gets. */
    function shell(overrides: Partial<ResolvedAgentConfig>) {
      const tools = buildAgentFilesystemToolSet(
        agentConfig({ conversationId: 'chat', workingDir: dir, ...overrides }),
        { approval },
      )
      return tools.filesystem_bash?.execute?.({ command: 'mkdir mark' }, {
        toolCallId: '1',
        messages: [],
      } as never) as Promise<{ text: string; isError?: boolean }>
    }

    async function answer(approved: boolean) {
      await Bun.sleep(5)
      const [question] = broker.list('chat')
      expect(question?.question).toContain('commands on your computer')
      expect(mark()).toBe(false)
      broker.answer(question?.id ?? '', { approved })
    }

    it('asks in manual mode: one no or one yes covers the run', async () => {
      const refused = shell({ accessMode: 'manual' })
      await answer(false)
      expect((await refused).isError).toBe(true)
      expect((await shell({ accessMode: 'manual' })).isError).toBe(true)
      expect(mark()).toBe(false)

      broker.withdrawConversation('chat')
      const allowed = shell({ accessMode: 'manual' })
      await answer(true)
      expect((await allowed).isError).toBeUndefined()
      expect(mark()).toBe(true)

      rmSync(join(dir, 'mark'), { recursive: true })
      expect((await shell({ accessMode: 'manual' })).isError).toBeUndefined()
      expect(mark()).toBe(true)
    })

    it('asks before a file is written or edited, with the same question', async () => {
      const file = join(dir, 'notes.txt')
      writeFileSync(file, 'old')
      const use = (name: string, args: object) =>
        buildAgentFilesystemToolSet(
          agentConfig({
            conversationId: 'chat',
            workingDir: dir,
            accessMode: 'manual',
          }),
          { approval },
        )[name]?.execute?.(args, {
          toolCallId: '1',
          messages: [],
        } as never) as Promise<{ text: string; isError?: boolean }>
      const write = () =>
        use('filesystem_write', { path: 'notes.txt', content: 'new' })
      const edit = () =>
        use('filesystem_edit', {
          path: 'notes.txt',
          old_string: 'old',
          new_string: 'new',
        })
      for (const change of [write, edit]) {
        const refused = change()
        await answer(false)
        expect((await refused).isError).toBe(true)
        expect(readFileSync(file, 'utf-8')).toBe('old')
        // The next run may ask again.
        broker.withdrawConversation('chat')
      }
      const allowed = edit()
      await answer(true)
      expect((await allowed).isError).toBeUndefined()
      expect(readFileSync(file, 'utf-8')).toBe('new')
      // The yes covers writing and the shell as well.
      expect((await write()).isError).toBeUndefined()
      expect((await shell({ accessMode: 'manual' })).isError).toBeUndefined()
      expect(broker.list()).toEqual([])
    })

    it('refuses in a scheduled run in manual mode', async () => {
      const result = await shell({
        accessMode: 'manual',
        isScheduledTask: true,
      })
      expect(result.text).toContain('nobody is there to answer')
      expect(mark()).toBe(false)
    })

    it('never asks in full access', async () => {
      for (const isScheduledTask of [false, true]) {
        await shell({ accessMode: 'full', isScheduledTask })
        expect(mark()).toBe(true)
        rmSync(join(dir, 'mark'), { recursive: true })
      }
      expect(broker.list()).toEqual([])
    })
  })

  it('keeps the full toolset in manual mode', () => {
    const tools = buildAgentFilesystemToolSet(
      agentConfig({
        accessMode: 'manual',
        workingDir: '/tmp/roo-workspace',
      }),
    )
    expect(Object.keys(tools)).toContain('filesystem_write')
    expect(Object.keys(tools)).toContain('filesystem_bash')
  })

  it("remembers the files the agent made, not the user's it changed", async () => {
    const workingDir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-files-')))
    const broker = new AskUserBroker()
    const approval = new CodeApproval({ broker })
    broker.subscribe(([question]) => {
      if (question) broker.answer(question.id, { approved: true })
    })
    try {
      writeFileSync(join(workingDir, 'old.txt'), 'old')
      const outputFileAccess = createBrowserOutputFileAccess()
      const { filesystem_write } = buildAgentFilesystemToolSet(
        agentConfig({
          accessMode: 'manual',
          conversationId: 'chat',
          workingDir,
        }),
        { outputFileAccess, approval },
      )
      for (const path of ['old.txt', 'new.txt']) {
        await filesystem_write.execute?.({ path, content: 'x' }, {} as never)
      }
      expect([...outputFileAccess.madeAt.keys()]).toEqual([
        join(workingDir, 'new.txt'),
      ])
    } finally {
      approval.close()
      rmSync(workingDir, { recursive: true, force: true })
    }
  })
})
