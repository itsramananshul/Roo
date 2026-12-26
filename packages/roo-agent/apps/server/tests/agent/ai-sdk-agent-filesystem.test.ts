import { describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import { buildAgentFilesystemToolSet } from '../../src/agent/ai-sdk-agent'
import type { ResolvedAgentConfig } from '../../src/agent/types'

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

  it('keeps the full toolset in manual mode, which is behavioural', () => {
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
