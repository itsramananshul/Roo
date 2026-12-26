/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The shared working folder of the CLI agents.
 *
 * The first attempt to make it was kept for as long as Roo ran, also when it
 * had failed, and the folder was never looked at again. One failed write, or a
 * folder removed later, then kept every agent from starting until a restart.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AcpxProvider, AcpxProviderSettings } from '@roo/acpx-ai-provider'
import { AcpAgentRuntime } from '../../../../src/lib/agents/acp/acp-agent-runtime'
import {
  acpWorkspaceDir,
  ROO_ACP_INSTRUCTIONS,
} from '../../../../src/lib/agents/acp/roo-instructions'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  )
})

const agent: AcpAgentDefinition = {
  id: 'claude-agent',
  name: 'Claude Code',
  type: 'claude',
  createdAt: 1,
  updatedAt: 1,
}

/** Like a real CLI, the fake agent cannot start in a folder that is missing. */
function createProvider({ cwd }: AcpxProviderSettings): AcpxProvider {
  return {
    prepare: async () => {
      if (!cwd || !existsSync(cwd)) throw new Error('spawn ENOENT')
    },
    close: async () => {},
    setMode: async () => {},
    // Auto sets the CLI's mode before the first message.
    runtime: { setMode: async () => {} },
  } as unknown as AcpxProvider
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'roo-acp-workspace-'))
  directories.push(root)
  const runtime = new AcpAgentRuntime({
    serverPort: 9100,
    rooDir: root,
    resourcesDir: join(root, 'resources'),
    stateDir: join(root, 'state'),
    createProvider,
  })
  const start = (conversationId: string) =>
    runtime.warm({
      agent,
      conversationId,
      browserToolLeaseToken: 'lease',
      readOnly: false,
      accessMode: 'auto',
    })
  return { root, workspace: acpWorkspaceDir(root), start }
}

describe('AcpAgentRuntime shared working folder', () => {
  it('makes the folder again after the first attempt failed', async () => {
    const { root, workspace, start } = await fixture()
    // A file where the folder's parent belongs makes the first attempt fail on
    // every platform.
    await writeFile(join(root, 'agents'), '')
    await expect(start('c1')).rejects.toThrow()

    await rm(join(root, 'agents'))
    await start('c1')
    await start('c2')
    expect(await readFile(join(workspace, 'CLAUDE.md'), 'utf8')).toBe(
      ROO_ACP_INSTRUCTIONS,
    )
  })

  it('makes the folder again when it was removed while Roo runs', async () => {
    const { workspace, start } = await fixture()
    await start('c1')
    await rm(workspace, { recursive: true })

    await Promise.all([start('c2'), start('c3')])
    expect(await readFile(join(workspace, 'AGENTS.md'), 'utf8')).toBe(
      ROO_ACP_INSTRUCTIONS,
    )
  })

  it('leaves the files of an existing folder alone', async () => {
    const { workspace, start } = await fixture()
    await start('c1')
    await writeFile(join(workspace, 'CLAUDE.md'), 'edited')

    await start('c2')
    expect(await readFile(join(workspace, 'CLAUDE.md'), 'utf8')).toBe('edited')
  })
})
