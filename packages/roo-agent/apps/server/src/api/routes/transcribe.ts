/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { TranscriptionModelV4 } from '@ai-sdk/provider'
import { Hono } from 'hono'
import { redactSecrets } from '../../agent/chat-error'
import { logger } from '../../lib/logger'
import { dbProviderStore } from '../../lib/providers/provider-store'
import {
  type LocalEngine,
  LocalTranscriptionError,
  type LocalTranscriptionErrorCode,
  LocalTranscriptionService,
} from '../../lib/transcription/local-transcription'
import {
  baseMediaType,
  createTranscriptionModel,
  listTranscriptionProviders,
  MAX_TRANSCRIPTION_AUDIO_BYTES,
  resolveTranscriptionTarget,
  type TranscriptionProviderLookup,
  transcribeAudio,
} from '../../lib/transcription/transcription-providers'

interface TranscribeRouteDeps {
  /** Injectable so resolution is testable without a database. */
  providerStore?: TranscriptionProviderLookup
  /** Injectable so tests never reach a real provider. */
  transcribe?: typeof transcribeAudio
  createModel?: (
    ...args: Parameters<typeof createTranscriptionModel>
  ) => TranscriptionModelV4
  /** Where the packaged `bin/roo-transcribe` helper lives. */
  resourcesDir?: string | null
  /** Injectable so tests never spawn the real on-device helper. */
  local?: LocalTranscriptionService
}

/** `engine` form values that stay on this machine. */
const LOCAL_ENGINES: Record<string, LocalEngine> = {
  local: 'apple',
  apple: 'apple',
  whisper: 'whisper',
}

const LOCAL_ERROR_STATUS: Record<
  LocalTranscriptionErrorCode,
  400 | 403 | 409 | 415 | 501 | 502
> = {
  unsupported_os: 501,
  helper_missing: 501,
  unsupported_format: 415,
  model_not_installed: 409,
  locale_unsupported: 400,
  permission_denied: 403,
  whisper_missing: 501,
  local_error: 502,
}

const optionalField = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

/**
 * Voice input's speech-to-text, for the side panel's push-to-talk.
 *
 * GET  /transcribe/providers      the user's providers that can transcribe.
 * GET  /transcribe/local/status   on-device engines: this Mac's speech model
 *                                 (installed locales, permission, download)
 *                                 and a detected whisper.cpp. `?language=`.
 * POST /transcribe/local/prepare  JSON `{ language }`: start the one-time
 *                                 model download; progress shows in status.
 * POST /transcribe                multipart: `audio` (the recorded clip) plus
 *                                 optional `engine` (`local` | `whisper`;
 *                                 absent = provider), `providerId`, `model`,
 *                                 `language`. Local engines need WAV audio.
 *
 * Errors carry a `code` so the panel can say exactly what to fix.
 */
export function createTranscribeRoutes(deps: TranscribeRouteDeps = {}) {
  const store = deps.providerStore ?? dbProviderStore
  const transcribe = deps.transcribe ?? transcribeAudio
  const createModel = deps.createModel ?? createTranscriptionModel
  const local =
    deps.local ??
    new LocalTranscriptionService({ resourcesDir: deps.resourcesDir })

  const localFailure = (error: unknown) => {
    if (error instanceof LocalTranscriptionError) {
      return {
        body: { code: error.code, error: error.message },
        status: LOCAL_ERROR_STATUS[error.code],
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    return {
      body: {
        code: 'local_error',
        error: `On-device transcription failed: ${message}`,
      },
      status: 502 as const,
    }
  }

  return new Hono()
    .get('/providers', async (c) => {
      return c.json({ providers: await listTranscriptionProviders(store) })
    })
    .get('/local/status', async (c) => {
      return c.json(await local.status(c.req.query('language')))
    })
    .post('/local/prepare', async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as {
        language?: unknown
      }
      const language = optionalField(body.language)
      try {
        const download = local.prepare(language)
        return c.json({ download, status: await local.status(language) })
      } catch (error) {
        const failure = localFailure(error)
        return c.json(failure.body, failure.status)
      }
    })
    .post('/', async (c) => {
      const body = await c.req.parseBody().catch(() => null)
      const audio = body?.audio
      if (!(audio instanceof File) || audio.size === 0) {
        return c.json(
          { code: 'no_audio', error: 'No audio was recorded.' },
          400,
        )
      }

      const localEngine = LOCAL_ENGINES[optionalField(body?.engine) ?? '']
      if (localEngine) {
        try {
          const result = await local.transcribe({
            engine: localEngine,
            audio: new Uint8Array(await audio.arrayBuffer()),
            mediaType: audio.type,
            language: optionalField(body?.language),
            signal: c.req.raw.signal,
          })
          return c.json(result)
        } catch (error) {
          const failure = localFailure(error)
          // Never log the audio; the code and message say what to fix.
          logger.warn('Local transcription failed', {
            engine: localEngine,
            code: failure.body.code,
          })
          return c.json(failure.body, failure.status)
        }
      }

      // The limit is the providers'; nothing is uploaded for a local engine.
      if (audio.size > MAX_TRANSCRIPTION_AUDIO_BYTES) {
        return c.json(
          {
            code: 'too_large',
            error: 'That recording is too long to transcribe in one go.',
          },
          413,
        )
      }

      const target = await resolveTranscriptionTarget(store, {
        providerId: optionalField(body?.providerId),
        model: optionalField(body?.model),
      })
      if (!target.ok) {
        return c.json({ code: target.code, error: target.message }, 400)
      }

      try {
        const text = await transcribe({
          model: createModel(target.row, target.model),
          audio: new Uint8Array(await audio.arrayBuffer()),
          mediaType: baseMediaType(audio.type),
          language: optionalField(body?.language),
          abortSignal: c.req.raw.signal,
        })
        return c.json({
          text,
          provider: { id: target.row.id, name: target.row.name },
          model: target.model,
        })
      } catch (error) {
        const message = redactSecrets(
          error instanceof Error ? error.message : String(error),
          [target.row.apiKey],
        )
        // Never log the request: it holds the user's voice. The provider's
        // error text is what tells them what is wrong (bad key, wrong model).
        logger.warn('Transcription failed', {
          providerId: target.row.id,
          model: target.model,
          error: message,
        })
        return c.json(
          {
            code: 'provider_error',
            error: `${target.row.name} couldn't transcribe the recording: ${message}`,
          },
          502,
        )
      }
    })
}
