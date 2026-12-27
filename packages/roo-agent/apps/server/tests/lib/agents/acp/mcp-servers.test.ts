/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterAll, describe, expect, it } from 'bun:test'
import { buildAcpMcpServers } from '../../../../src/lib/agents/acp/mcp-servers'

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request) {
    const path = new URL(request.url).pathname
    if (path.endsWith('/sse')) {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { Allow: 'GET' },
      })
    }
    return new Response(
      '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":"2025-03-26"}}',
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  },
})

afterAll(() => server.stop(true))

/** The custom apps an agent is given, as [name, url], for apps with these names. */
async function customApps(names: string[]): Promise<Array<[string, string]>> {
  const servers = await buildAcpMcpServers({
    serverPort: 9001,
    browserToolLeaseToken: 'lease',
    readOnly: false,
    browserContext: {
      customMcpServers: names.map((name, index) => ({
        name,
        url: `http://127.0.0.1:${server.port}/${index}`,
      })),
    },
  })
  return servers
    .slice(1)
    .map((server) => [server.name, 'url' in server ? server.url : ''])
}

describe('buildAcpMcpServers', () => {
  it('gives two custom apps with the same name different names', async () => {
    expect(await customApps(['Notes', 'Notes', 'Notes'])).toEqual([
      ['Notes', `http://127.0.0.1:${server.port}/0`],
      ['Notes-2', `http://127.0.0.1:${server.port}/1`],
      ['Notes-3', `http://127.0.0.1:${server.port}/2`],
    ])
  })

  it('tells apart names that agents read as the same', async () => {
    // Codex turns whitespace into "_", Claude Code every other character too.
    expect(
      (await customApps(['my notes', 'my_notes', 'my.notes'])).map(
        ([name]) => name,
      ),
    ).toEqual(['my notes', 'my_notes-2', 'my.notes-3'])
  })

  it('does not pick a number another app already has', async () => {
    const names = (await customApps(['Notes-2', 'Notes', 'Notes'])).map(
      ([name]) => name,
    )
    expect(names).toEqual(['Notes-2', 'Notes', 'Notes-3'])
  })

  it('keeps names that differ as they are', async () => {
    const names = ['Notes', 'notes', 'My Server', 'notes.example.com']
    expect((await customApps(names)).map(([name]) => name)).toEqual(names)
  })

  it('gives every custom app a name Codex accepts', async () => {
    const names = (
      await customApps([
        'Linear (work)',
        "Pat's notes",
        'Café',
        'Notizen für mich',
        'Notes & Tasks',
        'メモ',
        '日記',
        '☕',
      ])
    ).map(([name]) => name)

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

  it('tells apart names that only differ in characters Codex refuses', async () => {
    const names = (
      await customApps(['Café', 'Cafe', 'Notes!', 'Notes?', '(roo)'])
    ).map(([name]) => name)
    expect(names).toEqual(['Cafe', 'Cafe-2', 'Notes', 'Notes-2', 'roo-2'])
  })

  it('gives an SSE-only custom app the sse transport', async () => {
    const servers = await buildAcpMcpServers({
      serverPort: 9001,
      browserToolLeaseToken: 'lease',
      readOnly: false,
      browserContext: {
        customMcpServers: [
          {
            name: 'Old SSE',
            url: `http://127.0.0.1:${server.port}/sse`,
          },
          {
            name: 'New HTTP',
            url: `http://127.0.0.1:${server.port}/http`,
          },
        ],
      },
    })
    expect(servers).toEqual([
      expect.objectContaining({ name: 'roo', type: 'http' }),
      expect.objectContaining({ name: 'Old SSE', type: 'sse' }),
      expect.objectContaining({ name: 'New HTTP', type: 'http' }),
    ])
  })
})
