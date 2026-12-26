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
    const names = ['Notes', 'notes', 'My Server', 'notes.example.com']
    expect(customApps(names).map(([name]) => name)).toEqual(names)
  })

  it('gives every custom app a name Codex accepts', () => {
    const names = customApps([
      'Linear (work)',
      "Pat's notes",
      'Café',
      'Notizen für mich',
      'Notes & Tasks',
      'メモ',
      '日記',
      '☕',
    ]).map(([name]) => name)

    // Codex's own rule, after its adapter turned whitespace into "_". It
    // leaves out a server that breaks it and reports nothing.
    for (const name of names) {
      expect(name.replace(/\p{White_Space}/gu, '_')).toMatch(
        /^[a-zA-Z0-9_:@/.-]+$/,
      )
    }
    expect(names).toEqual([
      'Linear_work',
      'Pat_s_notes',
      'Cafe',
      'Notizen_fur_mich',
      'Notes_Tasks',
      'app',
      'app-2',
      'app-3',
    ])
  })

  it('tells apart names that only differ in characters Codex refuses', () => {
    const names = customApps(['Café', 'Cafe', 'Notes!', 'Notes?', '(roo)'])
    expect(names.map(([name]) => name)).toEqual([
      'Cafe',
      'Cafe-2',
      'Notes',
      'Notes-2',
      'roo-2',
    ])
  })
})
