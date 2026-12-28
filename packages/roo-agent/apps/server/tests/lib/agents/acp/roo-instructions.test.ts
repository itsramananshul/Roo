/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accessModeSection } from '../../../../src/agent/access-mode-rules'
import {
  acpWorkspaceDir,
  ensureAcpWorkspace,
  ROO_ACP_INSTRUCTIONS,
} from '../../../../src/lib/agents/acp/roo-instructions'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  )
})

describe('acpWorkspaceDir', () => {
  it('is a stable path under the Roo dir', () => {
    expect(acpWorkspaceDir('/home/x/.roo')).toBe(
      '/home/x/.roo/agents/acp-workspace',
    )
  })
})

describe('ROO_ACP_INSTRUCTIONS', () => {
  it('keeps work in background tabs and shows a tab only on purpose', () => {
    expect(ROO_ACP_INSTRUCTIONS).toContain('Work in background tabs')
    expect(ROO_ACP_INSTRUCTIONS).toContain('`tabs` action="show"')
    expect(ROO_ACP_INSTRUCTIONS).toContain(
      'Do not bounce the user between tabs',
    )
  })
})

describe('ensureAcpWorkspace', () => {
  it('creates the workspace and writes CLAUDE.md and AGENTS.md with the instructions', async () => {
    const rooDir = await mkdtemp(join(tmpdir(), 'acp-instructions-'))
    dirs.push(rooDir)

    const workspace = await ensureAcpWorkspace(rooDir)
    expect(workspace).toBe(acpWorkspaceDir(rooDir))

    const claude = await readFile(join(workspace, 'CLAUDE.md'), 'utf8')
    const agents = await readFile(join(workspace, 'AGENTS.md'), 'utf8')
    expect(claude).toBe(ROO_ACP_INSTRUCTIONS)
    expect(agents).toBe(ROO_ACP_INSTRUCTIONS)
    expect(claude).toContain('use only the MCP server named')
    expect(claude).toContain('browseros-neo')
  })

  it('gives no reason to stop that Full access does not have', () => {
    // The file is the same in every mode; a stricter one adds its own rules.
    expect(ROO_ACP_INSTRUCTIONS).toContain('or where your access mode says so')
    expect(ROO_ACP_INSTRUCTIONS).not.toMatch(
      /missing information|ambiguous options/,
    )
    expect(accessModeSection('auto')).toContain('information you cannot find')
  })

  it('is idempotent across repeated calls', async () => {
    const rooDir = await mkdtemp(join(tmpdir(), 'acp-instructions-'))
    dirs.push(rooDir)

    await ensureAcpWorkspace(rooDir)
    const workspace = await ensureAcpWorkspace(rooDir)
    expect(await readFile(join(workspace, 'CLAUDE.md'), 'utf8')).toBe(
      ROO_ACP_INSTRUCTIONS,
    )
  })
})
