/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * An ACP agent says when it starts whether it takes pictures. acpx refuses a
 * whole prompt that holds one for an agent that does not, so such an agent
 * gets the text recognized in the picture. This runs the real runtime against
 * a fake agent process (see fixtures/acp-runtime-probe.ts).
 */

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

const probeScript = join(import.meta.dir, 'fixtures', 'acp-runtime-probe.ts')

async function probeImages(imagesAccepted: boolean, incognito = false) {
  const child = Bun.spawn([process.execPath, probeScript, 'reply', 'image'], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      PROBE_IMAGES: imagesAccepted ? '1' : '',
      PROBE_INCOGNITO: incognito ? '1' : '',
    },
  })
  const killer = setTimeout(() => child.kill('SIGKILL'), 45_000)
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(killer)
  await child.exited
  const line = stdout
    .trim()
    .split('\n')
    .findLast((entry) => entry.startsWith('{"turns"'))
  if (!line) throw new Error(`probe printed nothing: ${stderr.slice(-2000)}`)
  return JSON.parse(line) as {
    turns: Array<{ chunks: string[] }>
    promptTexts: string[]
    promptImages: number[]
  }
}

describe('AcpAgentRuntime with pictures in the chat', () => {
  it('gives an agent that takes no pictures their text instead', async () => {
    const { turns, promptTexts, promptImages } = await probeImages(false)
    expect(turns[0]?.chunks).toContain('text:turn 1: done')
    expect(promptImages).toEqual([0])
    expect(promptTexts[0]).toContain('what is this')
    // The picture of the earlier message and the one of the new message.
    expect(promptTexts[0]?.match(/cannot see images/g)).toHaveLength(2)
  }, 60_000)

  it('does so in a chat that must not be saved', async () => {
    const { turns, promptImages } = await probeImages(false, true)
    expect(turns[0]?.chunks).toContain('text:turn 1: done')
    expect(promptImages).toEqual([0])
  }, 60_000)

  it('sends the pictures to an agent that takes them', async () => {
    const { turns, promptTexts, promptImages } = await probeImages(true)
    expect(turns[0]?.chunks).toContain('text:turn 1: done')
    expect(promptImages).toEqual([2])
    expect(promptTexts[0]).not.toContain('cannot see images')
  }, 60_000)
})
