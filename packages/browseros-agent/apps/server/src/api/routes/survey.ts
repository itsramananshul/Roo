import type { LLMConfig } from '@browseros/shared/schemas/llm'
import { zValidator } from '@hono/zod-validator'
import { type LanguageModel, type ModelMessage, streamText } from 'ai'
import { Hono } from 'hono'
import { z } from 'zod'
import { resolveLLMConfig } from '../../lib/clients/llm/config'
import { createLLMProvider } from '../../lib/clients/llm/provider'
import type { ProviderRow } from '../../lib/db/schema'
import { logger } from '../../lib/logger'
import {
  dbProviderStore,
  type ProviderStore,
} from '../../lib/providers/provider-store'
import {
  buildInterviewSystemPrompt,
  INTERVIEW_KICKOFF,
  SUMMARY_SYSTEM_PROMPT,
} from '../../lib/survey/interview-prompts'
import { providerRowToLlmConfig } from '../services/chat-provider-config'

/**
 * The product survey, run on the user's own model.
 *
 * It replaces a hosted interview service that sent every answer to a third
 * party. Each call is one plain model turn: no tools, no memory, nothing
 * written to the database. The extension keeps the transcript and the summary.
 */

// Payload bounds. An interview is a handful of short turns.
const MAX_MESSAGES = 60
const MAX_MESSAGE_CHARS = 8_000
const DEFAULT_MAX_QUESTIONS = 7

const SurveyMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().max(MAX_MESSAGE_CHARS),
})

const SurveyTurnRequestSchema = z.object({
  providerId: z.string().min(1).optional(),
  maxQuestions: z.number().int().min(3).max(12).optional(),
  messages: z.array(SurveyMessageSchema).max(MAX_MESSAGES),
})

const SurveySummaryRequestSchema = z.object({
  providerId: z.string().min(1).optional(),
  messages: z.array(SurveyMessageSchema).min(1).max(MAX_MESSAGES),
})

type SurveyMessage = z.infer<typeof SurveyMessageSchema>

type SurveyProviderLookup = Pick<
  ProviderStore,
  'getWithCredentials' | 'getDefaultWithCredentials' | 'listLlm'
>

interface SurveyModelInfo {
  provider: string
  model: string
}

interface SurveyRouteDeps {
  browserosId?: string
  /** Injectable so resolution is testable without a database. */
  providerStore?: SurveyProviderLookup
  /** Injectable so a test can supply a scripted model. */
  resolveModel?: (
    config: LLMConfig,
    browserosId?: string,
  ) => Promise<LanguageModel>
}

const NO_LLM_MESSAGE =
  'Connect a model provider in AI settings to take the survey.'

type SurveyProviderResolution =
  | { ok: true; row: ProviderRow }
  | { ok: false; message: string }

/**
 * The model that runs the interview: the one named, else the one selected.
 * A selected coding agent cannot hold a plain model conversation, so the
 * first model provider stands in for it.
 */
async function resolveSurveyProvider(
  store: SurveyProviderLookup,
  providerId: string | undefined,
): Promise<SurveyProviderResolution> {
  if (providerId) {
    const named = await store.getWithCredentials(providerId)
    if (!named) return { ok: false, message: `Unknown provider ${providerId}` }
    if (named.kind !== 'llm') {
      return {
        ok: false,
        message: `Provider ${named.id} is a coding agent and cannot run the survey`,
      }
    }
    return { ok: true, row: named }
  }

  const selected = await store.getDefaultWithCredentials()
  if (selected?.kind === 'llm') return { ok: true, row: selected }

  const [firstLlm] = await store.listLlm()
  if (!firstLlm) return { ok: false, message: NO_LLM_MESSAGE }
  const row = await store.getWithCredentials(firstLlm.id)
  return row ? { ok: true, row } : { ok: false, message: NO_LLM_MESSAGE }
}

async function defaultResolveModel(
  config: LLMConfig,
  browserosId?: string,
): Promise<LanguageModel> {
  return createLLMProvider(await resolveLLMConfig(config, browserosId))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Some providers reject a conversation that does not open with the user. */
function toInterviewMessages(messages: SurveyMessage[]): ModelMessage[] {
  return [
    { role: 'user', content: INTERVIEW_KICKOFF },
    ...messages.map(
      (m): ModelMessage =>
        m.role === 'user'
          ? { role: 'user', content: m.content }
          : { role: 'assistant', content: m.content },
    ),
  ]
}

function toTranscript(messages: SurveyMessage[]): string {
  return messages
    .map((m) => `${m.role === 'user' ? 'User' : 'Interviewer'}: ${m.content}`)
    .join('\n\n')
}

export function createSurveyRoutes(deps: SurveyRouteDeps = {}) {
  const store = deps.providerStore ?? dbProviderStore
  const resolveModel = deps.resolveModel ?? defaultResolveModel

  type Prepared =
    | { ok: true; model: LanguageModel; info: SurveyModelInfo }
    | { ok: false; message: string }

  const prepare = async (providerId?: string): Promise<Prepared> => {
    const resolution = await resolveSurveyProvider(store, providerId)
    if (!resolution.ok) return resolution
    const config = providerRowToLlmConfig(resolution.row)
    if (!config.provider || !config.model) {
      return { ok: false, message: NO_LLM_MESSAGE }
    }
    try {
      const model = await resolveModel(
        { ...config, provider: config.provider, model: config.model },
        deps.browserosId,
      )
      return {
        ok: true,
        model,
        info: { provider: config.provider, model: config.model },
      }
    } catch (error) {
      return { ok: false, message: errorMessage(error) }
    }
  }

  return (
    new Hono()
      /**
       * The interviewer's next message, as newline-delimited JSON events:
       * `start` (which model), `text` deltas, then `done` or `error`.
       */
      .post('/turn', zValidator('json', SurveyTurnRequestSchema), async (c) => {
        const { providerId, maxQuestions, messages } = c.req.valid('json')
        const prepared = await prepare(providerId)
        if (!prepared.ok) {
          return c.json({ success: false, message: prepared.message }, 400)
        }

        const signal = c.req.raw.signal
        const encoder = new TextEncoder()
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (event: Record<string, unknown>) => {
              try {
                controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
              } catch {
                // The client went away; nothing left to tell it.
              }
            }
            send({ type: 'start', model: prepared.info })
            try {
              // The AI SDK reports provider failures through onError while
              // the text stream itself ends cleanly.
              let captured: unknown = null
              const result = streamText({
                model: prepared.model,
                system: buildInterviewSystemPrompt(
                  maxQuestions ?? DEFAULT_MAX_QUESTIONS,
                ),
                messages: toInterviewMessages(messages),
                abortSignal: signal,
                onError: ({ error }) => {
                  captured = error
                },
              })
              for await (const delta of result.textStream) {
                if (delta) send({ type: 'text', delta })
              }
              if (captured) throw captured
              send({ type: 'done' })
            } catch (error) {
              if (!signal.aborted) {
                logger.warn('Survey turn failed', {
                  provider: prepared.info.provider,
                  error: errorMessage(error),
                })
                send({ type: 'error', message: errorMessage(error) })
              }
            } finally {
              try {
                controller.close()
              } catch {
                // Already closed by a cancelled client.
              }
            }
          },
        })

        return new Response(body, {
          headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache',
          },
        })
      })
      /** A JSON summary of the finished interview, as the model wrote it. */
      .post(
        '/summary',
        zValidator('json', SurveySummaryRequestSchema),
        async (c) => {
          const { providerId, messages } = c.req.valid('json')
          const prepared = await prepare(providerId)
          if (!prepared.ok) {
            return c.json({ success: false, message: prepared.message }, 400)
          }

          try {
            let captured: unknown = null
            const result = streamText({
              model: prepared.model,
              system: SUMMARY_SYSTEM_PROMPT,
              messages: [
                {
                  role: 'user',
                  content: `Interview transcript:\n\n${toTranscript(messages)}`,
                },
              ],
              abortSignal: c.req.raw.signal,
              onError: ({ error }) => {
                captured = error
              },
            })
            const chunks: string[] = []
            for await (const chunk of result.textStream) chunks.push(chunk)
            if (captured) throw captured
            const text = chunks.join('').trim()
            if (!text) {
              return c.json(
                {
                  success: false,
                  message: 'The model returned an empty summary',
                  model: prepared.info,
                },
                502,
              )
            }
            return c.json({ success: true, text, model: prepared.info })
          } catch (error) {
            logger.warn('Survey summary failed', {
              provider: prepared.info.provider,
              error: errorMessage(error),
            })
            return c.json(
              {
                success: false,
                message: errorMessage(error),
                model: prepared.info,
              },
              502,
            )
          }
        },
      )
  )
}
