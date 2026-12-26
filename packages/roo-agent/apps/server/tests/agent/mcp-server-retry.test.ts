/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it, mock } from 'bun:test'
import { McpServerRetry } from '../../src/agent/mcp-server-retry'

const URL_A = 'http://127.0.0.1:1/mcp'

describe('McpServerRetry', () => {
  it('uses a slow server from the message after its check succeeds', async () => {
    let finish: (connected: boolean) => void = () => {}
    const connect = mock(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        }),
    )
    const retry = new McpServerRetry(connect)

    expect(await retry.findConnectable([URL_A])).toEqual([])
    const started = performance.now()
    expect(await retry.findConnectable([URL_A])).toEqual([])
    expect(performance.now() - started).toBeLessThan(100)
    expect(connect).toHaveBeenCalledTimes(1)

    finish(true)
    await Bun.sleep(0)
    expect(await retry.findConnectable([URL_A])).toEqual([URL_A])
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('leaves a server alone that connects in checks but not in the chat', async () => {
    const connect = mock(async () => true)
    const retry = new McpServerRetry(connect)
    expect(await retry.findConnectable([URL_A])).toEqual([URL_A])

    retry.rebuilt([URL_A])

    expect(await retry.findConnectable([URL_A])).toEqual([])
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('checks a server again that went missing once more', async () => {
    const connect = mock(async () => true)
    const retry = new McpServerRetry(connect)
    await retry.findConnectable([URL_A])
    retry.rebuilt([])

    expect(await retry.findConnectable([URL_A])).toEqual([URL_A])
    expect(connect).toHaveBeenCalledTimes(2)
  })
})
