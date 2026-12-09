import { describe, expect, it } from 'bun:test'
import { noticeFromStatus, type UpdateStatus } from './updates'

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
})
