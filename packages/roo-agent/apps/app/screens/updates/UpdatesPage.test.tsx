import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { createElement, type FC } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

let hookState: {
  status: unknown
  isLoading: boolean
  error: Error | null
}

const idleMutation = { isPending: false, error: null, mutate: () => {} }

mock.module('@/modules/updates/updates.hooks', () => ({
  useUpdates: () => ({
    ...hookState,
    check: idleMutation,
    download: idleMutation,
    install: idleMutation,
    installing: false,
  }),
}))

let UpdatesPage: FC

beforeAll(async () => {
  UpdatesPage = (await import('./UpdatesPage')).UpdatesPage
})

function render() {
  return renderToStaticMarkup(createElement(UpdatesPage))
}

function checkNowButton(html: string): string {
  const match = html.match(/<button[^>]*>(?:(?!<\/button>).)*Check now/s)
  if (!match) throw new Error('Check now button not rendered')
  return match[0]
}

describe('UpdatesPage', () => {
  it('shows Checking… and no retry while the first load runs', () => {
    hookState = { status: undefined, isLoading: true, error: null }
    const html = render()

    expect(html).toContain('Checking…')
    expect(checkNowButton(html)).toContain('disabled=""')
  })

  it('stops saying Checking… and lets Check now retry after a failed load', () => {
    hookState = {
      status: undefined,
      isLoading: false,
      error: new Error('connection refused'),
    }
    const html = render()

    expect(html).toContain('connection refused')
    expect(html).not.toContain('Checking…')
    expect(html).toContain('Update status is unknown.')
    expect(checkNowButton(html)).not.toContain('disabled=""')
  })

  it('does not show an old failed install when Roo is up to date', () => {
    hookState = {
      status: {
        repo: 'itsramananshul/Roo',
        current: '0.0.200',
        currentSource: 'server',
        latest: '0.0.200',
        available: false,
        notes: null,
        releaseName: null,
        releaseUrl: null,
        publishedAt: null,
        asset: null,
        checkedAt: '2026-12-09T00:00:00.000Z',
        download: { phase: 'idle', version: null, received: 0, total: 0 },
        install: {
          supported: true,
          lastResult: {
            result: 'failed',
            reason: 'could not mount the DMG',
            at: '2026-10-01T00:00:00Z',
          },
        },
      },
      isLoading: false,
      error: null,
    }
    const html = render()

    expect(html).toContain('Roo is up to date.')
    expect(html).not.toContain('The last update attempt failed')
  })

  it('shows a ready download and its install button when the check fails', () => {
    hookState = {
      status: {
        repo: 'itsramananshul/Roo',
        current: '0.0.169',
        currentSource: 'server',
        latest: '0.0.170',
        available: true,
        notes: null,
        releaseName: null,
        releaseUrl: null,
        publishedAt: null,
        asset: {
          name: 'Roo-0.0.170-arm64.dmg',
          size: 1,
          url: 'https://github.com/itsramananshul/Roo/releases/download/v0.0.170/Roo-0.0.170-arm64.dmg',
        },
        checkedAt: '2026-12-09T00:00:00.000Z',
        error: 'Could not reach GitHub: The operation timed out.',
        errorKind: 'offline',
        download: {
          phase: 'ready',
          version: '0.0.170',
          received: 1,
          total: 1,
        },
        install: { supported: true },
      },
      isLoading: false,
      error: null,
    }
    const html = render()

    expect(html).toContain('check for updates')
    expect(html).not.toContain('cannot be installed here')
    expect(html).toContain('Install and restart')
  })
})
