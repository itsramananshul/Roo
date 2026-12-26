import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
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

    it('asks in manual mode: a no stops the call, one yes covers the run', async () => {
      const refused = shell({ accessMode: 'manual' })
      await answer(false)
      expect((await refused).isError).toBe(true)
      expect(mark()).toBe(false)

      const allowed = shell({ accessMode: 'manual' })
      await answer(true)
      expect((await allowed).isError).toBeUndefined()
      expect(mark()).toBe(true)

      rmSync(join(dir, 'mark'), { recursive: true })
      expect((await shell({ accessMode: 'manual' })).isError).toBeUndefined()
      expect(mark()).toBe(true)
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
    try {
      writeFileSync(join(workingDir, 'old.txt'), 'old')
      const outputFileAccess = createBrowserOutputFileAccess()
      const { filesystem_write } = buildAgentFilesystemToolSet(
        agentConfig({ accessMode: 'manual', workingDir }),
        { outputFileAccess },
      )
      for (const path of ['old.txt', 'new.txt']) {
        await filesystem_write.execute?.({ path, content: 'x' }, {} as never)
      }
      expect([...outputFileAccess.madeAt.keys()]).toEqual([
        join(workingDir, 'new.txt'),
      ])
    } finally {
      rmSync(workingDir, { recursive: true, force: true })
    }
  })
})
