import { afterEach, describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import {
  captureScreenshotWithAnnotations,
  screenshotCaptureTiming,
} from './screenshot'

const savedAttemptMs = screenshotCaptureTiming.attemptMs

afterEach(() => {
  screenshotCaptureTiming.attemptMs = savedAttemptMs
})

function captureWith(
  captureScreenshot: () => Promise<{ data: string }>,
): Promise<{ data: string }> {
  const pageSession = {
    Page: { captureScreenshot },
  } as unknown as ProtocolApi
  return captureScreenshotWithAnnotations({
    pageSession,
    observer: {} as never,
    options: { format: 'jpeg' },
  })
}

describe('a screenshot capture left waiting by navigation', () => {
  it('tries once more on the new page instead of waiting for the CDP timeout', async () => {
    screenshotCaptureTiming.attemptMs = 30
    let calls = 0
    const started = Date.now()
    const result = await captureWith(() => {
      calls += 1
      if (calls === 1) return new Promise(() => {})
      return Promise.resolve({ data: 'aGVsbG8=' })
    })
    expect(result.data).toBe('aGVsbG8=')
    expect(calls).toBe(2)
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('retries when the first capture fails as the old page goes away', async () => {
    screenshotCaptureTiming.attemptMs = 30
    let calls = 0
    const result = await captureWith(() => {
      calls += 1
      if (calls === 1)
        return Promise.reject(new Error('Execution context was destroyed'))
      return Promise.resolve({ data: 'b2s=' })
    })
    expect(result.data).toBe('b2s=')
    expect(calls).toBe(2)
  })

  it('returns a slow capture that answers after the retry started', async () => {
    screenshotCaptureTiming.attemptMs = 30
    let calls = 0
    const result = await captureWith(() => {
      calls += 1
      if (calls === 1) {
        return Bun.sleep(200).then(() => ({ data: 'c2xvdw==' }))
      }
      return new Promise(() => {})
    })
    expect(result.data).toBe('c2xvdw==')
    expect(calls).toBe(2)
  })

  it('fails at once when both captures reject', async () => {
    screenshotCaptureTiming.attemptMs = 30
    let calls = 0
    const started = Date.now()
    await expect(
      captureWith(() => {
        calls += 1
        return Promise.reject(new Error('old page gone'))
      }),
    ).rejects.toThrow('old page gone')
    expect(calls).toBe(2)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('gives up after the retry and releases the capture queue', async () => {
    screenshotCaptureTiming.attemptMs = 30
    let calls = 0
    await expect(
      captureWith(() => {
        calls += 1
        if (calls <= 2) return new Promise(() => {})
        return Promise.resolve({ data: 'b2s=' })
      }),
    ).rejects.toThrow('did not answer the screenshot')
    expect(calls).toBe(2)
    const next = await captureWith(() => Promise.resolve({ data: 'b2s=' }))
    expect(next.data).toBe('b2s=')
  })
})
