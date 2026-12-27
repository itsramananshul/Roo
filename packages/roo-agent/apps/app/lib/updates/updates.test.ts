import { describe, expect, it } from 'bun:test'
import {
  installFailedSince,
  noticeForRunningVersion,
  noticeFromStatus,
  type UpdateStatus,
} from './updates'

function status(overrides: Partial<UpdateStatus>): UpdateStatus {
  return {
    repo: 'itsramananshul/Roo',
    current: '0.0.169',
    currentSource: 'server',
    latest: '0.0.170',
    available: true,
    notes: null,
    releaseName: null,
    releaseUrl: null,
    publishedAt: null,
    asset: null,
    checkedAt: '2026-12-09T00:00:00.000Z',
    download: { phase: 'idle', version: null, received: 0, total: 0 },
    install: { supported: true },
    ...overrides,
  }
}

describe('noticeFromStatus', () => {
  it('records a known update', () => {
    expect(noticeFromStatus(status({}))).toEqual({
      latest: '0.0.170',
      current: '0.0.169',
      checkedAt: '2026-12-09T00:00:00.000Z',
    })
  })

  it('clears the notice only when the check knows Roo is current', () => {
    expect(noticeFromStatus(status({ available: false }))).toBeNull()
  })

  it('leaves the notice alone when the answer is unknown', () => {
    expect(
      noticeFromStatus(
        status({ available: null, latest: null, error: 'offline' }),
      ),
    ).toBeUndefined()
  })

  it('clears a notice when a failed check says that version is running', () => {
    const notice = {
      latest: '0.0.170',
      current: '0.0.169',
      checkedAt: '2026-12-09T00:00:00.000Z',
    }
    expect(
      noticeFromStatus(
        status({
          available: null,
          latest: null,
          current: '0.0.170',
          error: 'offline',
        }),
        notice,
      ),
    ).toBeNull()
  })

  it('clears a notice when a failed check says a newer version is running', () => {
    const notice = {
      latest: '0.0.170',
      current: '0.0.169',
      checkedAt: '2026-12-09T00:00:00.000Z',
    }
    expect(
      noticeFromStatus(
        status({
          available: null,
          latest: null,
          current: '0.0.180',
          error: 'offline',
        }),
        notice,
      ),
    ).toBeNull()
  })
})

describe('noticeForRunningVersion', () => {
  const notice = {
    latest: '0.0.200',
    current: '0.0.199',
    checkedAt: '2026-12-09T00:00:00.000Z',
  }

  it('drops a notice for the version that is now running', () => {
    expect(noticeForRunningVersion(notice, '0.0.200')).toBeNull()
    expect(
      noticeForRunningVersion({ ...notice, latest: 'v0.0.200' }, '0.0.200'),
    ).toBeNull()
  })

  it('drops a notice when the running version is newer than it', () => {
    expect(noticeForRunningVersion(notice, '0.0.201')).toBeNull()
    expect(noticeForRunningVersion(notice, '0.1.0')).toBeNull()
  })

  it('keeps a notice for a newer version', () => {
    expect(noticeForRunningVersion(notice, '0.0.199')).toBe(notice)
    expect(noticeForRunningVersion(notice, null)).toBe(notice)
    expect(noticeForRunningVersion(null, '0.0.200')).toBeNull()
  })

  it('drops a notice when the running version is newer than the notice', () => {
    expect(noticeForRunningVersion(notice, '0.0.201')).toBeNull()
    expect(
      noticeForRunningVersion({ ...notice, latest: 'v0.0.200' }, '0.0.201'),
    ).toBeNull()
    expect(noticeForRunningVersion(notice, '0.0.200-rc.1')).toBe(notice)
  })
})

describe('installFailedSince', () => {
  const after = (lastResult: UpdateStatus['install']['lastResult']) =>
    status({ install: { supported: true, lastResult } })
  const started = Date.parse('2026-12-26T10:00:00.700Z')

  it('reports a failure of the install that was just started', () => {
    // The helper writes whole seconds.
    for (const at of ['2026-12-26T10:00:00Z', '2026-12-26T10:00:09Z']) {
      const failed = { result: 'failed' as const, reason: 'no space', at }
      expect(installFailedSince(after(failed), started)).toBe(true)
    }
  })

  it('ignores earlier failures, successes and missing results', () => {
    const at = '2026-12-26T09:59:00Z'
    const old = { result: 'failed' as const, reason: 'no space', at }
    const ok = { result: 'ok' as const, reason: 'installed', at }
    expect(installFailedSince(after(old), started)).toBe(false)
    expect(
      installFailedSince(after({ ...ok, at: '2026-12-26T10:00:09Z' }), started),
    ).toBe(false)
    expect(installFailedSince(after(null), started)).toBe(false)
    expect(installFailedSince(undefined, started)).toBe(false)
  })

  it('reports a failure seen after an install started even with an older result time', () => {
    const failed = {
      result: 'failed' as const,
      reason: 'no space',
      at: '2026-12-26T00:00:00Z',
    }
    expect(installFailedSince(after(failed), started, null)).toBe(true)
    const previous = { ...failed, at: '2026-12-26T09:00:00Z' }
    expect(installFailedSince(after(failed), started, previous)).toBe(true)
  })

  it('ignores the failure that was already present when this install started', () => {
    const failed = {
      result: 'failed' as const,
      reason: 'no space',
      at: '2026-12-26T00:00:00Z',
    }
    expect(installFailedSince(after(failed), started, failed)).toBe(false)
    const ok = {
      result: 'ok' as const,
      reason: 'installed',
      at: '2026-12-26T09:00:00Z',
    }
    expect(installFailedSince(after(failed), started, ok)).toBe(true)
  })

  it('notices a retried failure in the same whole second', () => {
    const failed = {
      result: 'failed' as const,
      reason: 'no space',
      at: '2026-12-26T10:00:00Z',
    }
    const retriedAt = Date.parse('2026-12-26T10:00:00.300Z')
    expect(installFailedSince(after(failed), retriedAt, failed)).toBe(true)
  })
})
