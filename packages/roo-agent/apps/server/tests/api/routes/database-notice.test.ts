/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabaseNoticeRoutes } from '../../../src/api/routes/database-notice'
import { noticePath } from '../../../src/lib/db/damaged/notice'

const notice = {
  kind: 'replaced' as const,
  id: 'first',
  keptFile: '/data/roo-damaged-2026-12-26-014530.sqlite',
  chats: 3,
  cutShort: 0,
  complete: true,
}

describe('/database-notice', () => {
  const folder = mkdtempSync(join(tmpdir(), 'roo-database-notice-'))
  const app = createDatabaseNoticeRoutes({ folder: () => folder })
  const read = async (path = '/', init?: RequestInit) =>
    (await app.request(path, init)).json()

  afterEach(() => rmSync(noticePath(folder), { force: true }))

  it('has nothing to tell normally', async () => {
    expect(await read()).toEqual({ notice: null })
  })

  it('tells until the message is closed, then never again', async () => {
    writeFileSync(noticePath(folder), JSON.stringify(notice))
    expect(await read()).toEqual({ notice })
    expect(await read()).toEqual({ notice })
    expect(await read('/first', { method: 'DELETE' })).toEqual({ notice: null })
    expect(await read()).toEqual({ notice: null })
  })

  it('keeps a newer message when an older one is closed', async () => {
    writeFileSync(
      noticePath(folder),
      JSON.stringify({ ...notice, id: 'second' }),
    )
    expect(await read('/first', { method: 'DELETE' })).toMatchObject({
      notice: { id: 'second' },
    })
  })

  it('ignores an unreadable message file', async () => {
    writeFileSync(noticePath(folder), '{')
    expect(await read()).toEqual({ notice: null })
  })
})
