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
})
