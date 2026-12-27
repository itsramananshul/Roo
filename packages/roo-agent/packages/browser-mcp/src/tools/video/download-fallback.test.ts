import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { setVideoSpeechTranscriber } from './audio'
import type { MediaItem } from './media'
import { mediaTranscript } from './transcript'

describe('a media file the browser downloads instead of showing', () => {
  it('falls back to recording instead of failing on the background tab', async () => {
    let recordTried = false
    const pageSession = {
      Runtime: {
        evaluate: async () => ({
          result: {
            value: { ok: false, fetchFailed: true, error: 'Failed to fetch' },
          },
        }),
      },
    } as unknown as ProtocolApi
    const tabSession = {
      Runtime: { evaluate: async () => ({ result: { value: true } }) },
      Page: {
        setDownloadBehavior: async () => ({}),
        addScriptToEvaluateOnNewDocument: async () => ({ identifier: '1' }),
        navigate: async () => ({ errorText: 'net::ERR_ABORTED' }),
      },
    } as unknown as ProtocolApi
    const browser = {
      runFirstInCrossOriginFrames: async () => {},
      pages: {
        newPage: async () => 2,
        getSession: async () => ({ session: tabSession, sessionId: 'tab' }),
        close: async () => {},
      },
    } as unknown as BrowserSession
    const recordSession = {
      Runtime: {
        evaluate: async () => {
          recordTried = true
          return {
            result: {
              value: { ok: false, fatal: true, error: 'no audio track' },
            },
          }
        },
      },
    } as unknown as ProtocolApi
    const item: MediaItem = {
      index: 0,
      tag: 'video',
      title: '',
      src: 'http://localhost:4567/pubf',
      source: 'url',
      drm: false,
      duration: 12,
      currentTime: 0,
      paused: true,
      ended: false,
      muted: false,
      playbackRate: 1,
      readyState: 4,
      networkState: 1,
      videoWidth: 640,
      videoHeight: 360,
      rect: { x: 0, y: 0, width: 640, height: 360 },
      tracks: [],
    }
    setVideoSpeechTranscriber(async () => ({ text: 'hello' }))
    try {
      await expect(
        mediaTranscript({
          ctx: { session: browser },
          session: pageSession,
          pageUrl: 'http://localhost:4567/',
          item,
          options: { source: 'audio', speed: 1 },
          drive: async () => ({ session: recordSession, item }),
        }),
      ).rejects.toThrow('cannot record the audio: no audio track')
    } finally {
      setVideoSpeechTranscriber(undefined)
    }
    expect(recordTried).toBe(true)
  })
})
