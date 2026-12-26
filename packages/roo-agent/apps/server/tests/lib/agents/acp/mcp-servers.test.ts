/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { buildAcpMcpServers } from '../../../../src/lib/agents/acp/mcp-servers'

/** The custom apps an agent is given, as [name, url], for apps with these names. */
function customApps(names: string[]): Array<[string, string]> {
  const servers = buildAcpMcpServers({
    serverPort: 9001,
    browserToolLeaseToken: 'lease',
    readOnly: false,
    browserContext: {
      customMcpServers: names.map((name, index) => ({
        name,
        url: `https://mcp.example.com/${index}`,
      })),
    },
  })
  return servers
    .slice(1)
    .map((server) => [server.name, 'url' in server ? server.url : ''])
}

describe('buildAcpMcpServers', () => {
  it('gives two custom apps with the same name different names', () => {
    expect(customApps(['Notes', 'Notes', 'Notes'])).toEqual([
      ['Notes', 'https://mcp.example.com/0'],
      ['Notes-2', 'https://mcp.example.com/1'],
      ['Notes-3', 'https://mcp.example.com/2'],
    ])
  })

  it('tells apart names that agents read as the same', () => {
    // Codex turns whitespace into "_", Claude Code every other character too.
    expect(
      customApps(['my notes', 'my_notes', 'my.notes']).map(([name]) => name),
    ).toEqual(['my notes', 'my_notes-2', 'my.notes-3'])
  })

  it('does not pick a number another app already has', () => {
    const names = customApps(['Notes-2', 'Notes', 'Notes']).map(
      ([name]) => name,
    )
    expect(names).toEqual(['Notes-2', 'Notes', 'Notes-3'])
  })

  it('keeps names that differ as they are', () => {
    const names = ['Notes', 'notes', 'My Server', 'Café']
    expect(customApps(names).map(([name]) => name)).toEqual(names)
  })
})
