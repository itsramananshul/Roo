/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { killTrackedChild } from '../../../../src/lib/agents/acp/acp-agent-runtime'

describe('killTrackedChild', () => {
  it('ends the whole process tree on Windows', () => {
    const calls: unknown[] = []
    const killed = killTrackedChild(4242, 'win32', (command, args) => {
      calls.push([command, args])
      return { status: 0 }
    })
    expect(killed).toBe(true)
    expect(calls).toEqual([['taskkill', ['/T', '/F', '/PID', '4242']]])
  })

  it('reports an agent Windows could not end', () => {
    expect(killTrackedChild(4242, 'win32', () => ({ status: 128 }))).toBe(false)
  })

  it('leaves a process Roo did not start alone elsewhere', () => {
    expect(killTrackedChild(1, 'darwin')).toBe(false)
  })
})
