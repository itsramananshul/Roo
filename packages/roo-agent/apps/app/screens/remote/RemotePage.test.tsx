import { expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const mutation = (error: Error | null = null) => ({
  mutate: () => {},
  isPending: false,
  error,
})
let remote: Record<string, unknown> = {}
mock.module('@/modules/remote/remote.hooks', () => ({
  useRemote: () => remote,
}))
const { RemotePage } = await import('./RemotePage')

// Both are access controls: a phone that could not be cut off must not look
// like a click that simply did nothing.
it('says so when a phone or the whole feature could not be cut off', () => {
  remote = {
    status: { enabled: true, lanUrls: [], devices: [], pairing: null },
    pairing: null,
    qrUrl: null,
    isLoading: false,
    error: null,
    setEnabled: mutation(new Error('Failed to fetch')),
    createPairing: mutation(),
    revoke: mutation(new Error('Unknown device')),
  }
  const page = renderToStaticMarkup(createElement(RemotePage))
  expect(page).toContain('Could not change remote access: Failed to fetch')
  expect(page).toContain('Could not revoke the device: Unknown device')
})

it('names the phone switch for screen readers', () => {
  remote = {
    status: { enabled: false, lanUrls: [], devices: [], pairing: null },
    pairing: null,
    qrUrl: null,
    isLoading: false,
    error: null,
    setEnabled: mutation(),
    createPairing: mutation(),
    revoke: mutation(),
  }
  const page = renderToStaticMarkup(createElement(RemotePage))
  expect(page).toContain('aria-label="Allow paired phones"')
})
