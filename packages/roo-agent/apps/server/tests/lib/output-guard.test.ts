/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FAKE_KEY = 'fake-key-0123456789'

/** Everything a process like the server prints; the launchers keep it. */
async function outputOf(
  script: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'roo-output-')))
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, script),
        ...args.map((arg) => (arg === '<dir>' ? dir : arg)),
      ],
      {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: dir,
          USERPROFILE: dir,
          TMPDIR: dir,
          ROO_DIR: dir,
          NODE_ENV: 'production',
          FAKE_KEY,
          ...env,
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return `${out}\n${err}`
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe.skipIf(process.platform === 'win32')(
  'output of an agent the libraries cannot read',
  () => {
    it.each([
      ['chat', 'text', 'Failed to parse JSON message'],
      ['chat', 'late text', 'Failed to parse JSON message'],
      ['chat', 'unknown id', 'Got response to unknown request'],
      ['chat', 'bad update', 'Error handling notification'],
      ['probe', 'text', 'Failed to parse JSON message'],
      ['probe', 'object', 'Invalid message'],
      ['probe', 'unknown id', 'Got response to unknown request'],
    ])(
      'is not kept: %s, %s',
      async (what, mode, label) => {
        const output = await outputOf(
          'agents/acp/fixtures/noisy-agent-probe.ts',
          ['<dir>', what, mode],
        )
        expect(output).toContain(label)
        expect(output).not.toContain(FAKE_KEY)
      },
      30_000,
    )

    it('is not kept in development either', async () => {
      const output = await outputOf(
        'agents/acp/fixtures/noisy-agent-probe.ts',
        ['<dir>', 'chat', 'text'],
        { NODE_ENV: 'test' },
      )
      expect(output).not.toContain(FAKE_KEY)
    }, 30_000)
  },
)

describe('what the server prints once agents may be running', () => {
  const probe = (what: string) => outputOf('fixtures/output-probe.ts', [what])

  it('leaves out what a library prints, however it prints it', async () => {
    const output = await probe('library')
    expect(output).not.toContain(FAKE_KEY)
    expect(output).toContain('"text":"Failed to parse JSON message:"')
    expect(output).toContain('"text":"[acpx]"')
  }, 30_000)

  it('keeps why the server did not start', async () => {
    expect(await probe('server does not start')).toContain(
      '[FATAL] Failed to start HTTP server on port 9216: no free socket',
    )
  }, 30_000)

  it('keeps a crash', async () => {
    expect(await probe('crash')).toContain('the crash')
  }, 30_000)

  it("keeps the browser connection's own messages", async () => {
    const output = await probe('browser log')
    expect(output).toContain('CDP keepalive failed')
    expect(output).toContain('attempt')
  }, 30_000)

  it('keeps a start-up error of the real entry point', async () => {
    expect(await outputOf('../../src/index.ts', [])).toContain(
      '--config is required',
    )
  }, 30_000)
})
