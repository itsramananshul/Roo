/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Personal memory for the assistant: what a turn is shown, and what a finished
 * turn teaches.
 *
 * The read path is deterministic and local: pinned notes plus FTS matches over
 * the user's message. The write path is a small structured-output call made
 * after a completed, persisted turn. Both paths are best-effort by design — a
 * memory failure must never cost the user their answer.
 */

import { TIMEOUTS } from '@browseros/shared/constants/timeouts'
import type { LLMConfig } from '@browseros/shared/schemas/llm'
import { generateObject } from 'ai'
import { z } from 'zod'
import { resolveLLMConfig } from '../clients/llm/config'
import { createLLMProvider } from '../clients/llm/provider'
import type { ProviderRow } from '../db/schema'
import { logger } from '../logger'
import { dbProviderStore } from '../providers/provider-store'
import {
  dbMemoryStore,
  type MemoryNoteKind,
  type MemoryRetrieval,
  type MemoryStore,
} from './memory-store'

export const MemoryExtractionSchema = z.object({
  notes: z
    .array(
      z.object({
        text: z.string().trim().min(1).max(500),
        kind: z.enum(['fact', 'preference', 'project', 'instruction']),
        /**
         * Ids of notes this one replaces. The extractor is told which existing
         * notes the turn retrieved and may only name those, so it cannot
         * delete a note it never saw.
         */
        supersedes: z.array(z.string()).max(5).optional(),
      }),
    )
    .max(5),
  summary: z.string().trim().max(1200).optional(),
  topics: z.array(z.string().trim().min(1).max(60)).max(8).optional(),
})

export type MemoryExtraction = z.infer<typeof MemoryExtractionSchema>

export interface MemoryLearnInput {
  conversationId: string
  userMessage: string
  assistantMessage: string
  /** The notes the turn was shown; the only legal `supersedes` targets. */
  candidates: MemoryRetrieval
}

export type MemoryExtractor = (
  input: MemoryLearnInput,
) => Promise<MemoryExtraction | null>

export interface MemoryServiceDeps {
  store?: MemoryStore
  browserosId?: string
  /** Injectable so extraction has no network dependency in tests. */
  extract?: MemoryExtractor
}

const EXTRACTION_SYSTEM_PROMPT = `You maintain the local, user-inspectable memory of a browser assistant.

Read the user message and the assistant reply, then decide what is worth remembering for future conversations. Store only standing information that will still matter later:
- durable facts about the user and their work
- stable preferences and working style
- ongoing projects, goals, and constraints
- an explicit instruction from the user about how the assistant should behave (for example "remember that I prefer short answers")

Do not store:
- one-off page content, search results, or the details of a temporary task
- anything the user did not state about themselves or their work
- secrets or sensitive identifiers: passwords, API keys, tokens, card or bank numbers, government ids, health conditions, precise home addresses
- guesses or inferences the user never confirmed

When the user says to remember something, treat it as an explicit instruction and store it.

If a new note contradicts or replaces an existing note listed under "Existing notes", return the replacement and list the old note id in \`supersedes\`. Otherwise leave \`supersedes\` empty. Never invent ids.

Also return a two-to-three sentence summary of this conversation and a few topic words. The summary replaces the previous summary for this conversation, which may be supplied below.

Return no notes when nothing qualifies; an empty list is the normal case.`

const MEMORY_KIND_LABELS: Record<MemoryNoteKind, string> = {
  fact: 'fact',
  preference: 'preference',
  project: 'project',
  instruction: 'instruction',
}

function buildExtractionPrompt(input: MemoryLearnInput): string {
  const existing = input.candidates.notes.length
    ? input.candidates.notes
        .map(
          (note) =>
            `- id=${note.id} (${MEMORY_KIND_LABELS[note.kind]}) ${note.text}`,
        )
        .join('\n')
    : '(none retrieved)'

  return [
    'Existing notes retrieved for this turn:',
    existing,
    '',
    'User message:',
    input.userMessage.slice(0, 6000),
    '',
    'Assistant reply:',
    input.assistantMessage.slice(0, 6000),
  ].join('\n')
}

/**
 * Turns a stored provider row into the config the existing LLM factory takes.
 * This mirrors `providerRowToLlmConfig`, kept local so `lib/` never imports
 * the API layer.
 */
function toLlmConfig(row: ProviderRow): LLMConfig {
  return {
    provider: row.type as LLMConfig['provider'],
    providerId: row.id,
    model: row.modelId ?? undefined,
    apiKey: row.apiKey ?? undefined,
    baseUrl: row.baseUrl ?? undefined,
    headers: row.headers ?? undefined,
    resourceName: row.resourceName ?? undefined,
    region: row.region ?? undefined,
    accessKeyId: row.accessKeyId ?? undefined,
    secretAccessKey: row.secretAccessKey ?? undefined,
    sessionToken: row.sessionToken ?? undefined,
    reasoningEffort: row.reasoningEffort as LLMConfig['reasoningEffort'],
    reasoningSummary: row.reasoningSummary as LLMConfig['reasoningSummary'],
  }
}

/**
 * The model that extracts memories.
 *
 * It is intentionally not the conversation's model: extraction also has to run
 * for ACP conversations, which have no LLM config of their own, and a turn's
 * own tool-heavy model may be more expensive than this job needs. The
 * selected LLM provider wins; a selected coding agent falls back to the first
 * LLM provider, the same rule /refine-prompt uses.
 */
async function resolveMemoryProvider(
  browserosId?: string,
): Promise<ReturnType<typeof createLLMProvider> | null> {
  let row = await dbProviderStore.getDefaultWithCredentials()
  if (row?.kind !== 'llm') {
    const [firstLlm] = await dbProviderStore.listLlm()
    row = firstLlm
      ? await dbProviderStore.getWithCredentials(firstLlm.id)
      : null
  }
  if (row?.kind !== 'llm' || !row.modelId) return null

  const resolved = await resolveLLMConfig(
    { ...toLlmConfig(row), model: row.modelId },
    browserosId,
  )
  return createLLMProvider(resolved)
}

const defaultExtractor: MemoryExtractor = async (input) => {
  try {
    // Lazy so a fork with no LLM provider simply never learns, without
    // failing the turn or paying a provider lookup per run.
    const model = await resolveMemoryProvider()
    if (!model) return null

    const { object } = await generateObject({
      model,
      schema: MemoryExtractionSchema,
      system: EXTRACTION_SYSTEM_PROMPT,
      prompt: buildExtractionPrompt(input),
      temperature: 0,
      abortSignal: AbortSignal.timeout(TIMEOUTS.MEMORY_EXTRACTION),
    })
    return object
  } catch (error) {
    logger.debug('Memory extraction skipped', {
      message: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * Owns the memory read and write paths. `ChatService` holds one instance so
 * both LLM and ACP conversations use the same store and extraction rules.
 */
export class MemoryService {
  private readonly store: MemoryStore

  constructor(private readonly deps: MemoryServiceDeps = {}) {
    this.store = deps.store ?? dbMemoryStore
  }

  /** What the next turn should see. Never throws on a read failure. */
  async retrieve(
    query: string,
    conversationId: string,
  ): Promise<MemoryRetrieval> {
    try {
      const retrieval = await this.store.retrieve(conversationId, query)
      if (retrieval.notes.length) {
        await this.store.markNotesUsed(retrieval.notes.map((note) => note.id))
      }
      return retrieval
    } catch (error) {
      logger.warn('Memory retrieval failed', {
        conversationId,
        message: error instanceof Error ? error.message : String(error),
      })
      return { notes: [], summaries: [] }
    }
  }

  /**
   * Applies what a finished turn taught. Runs after the answer has already
   * streamed and persisted, so nothing here can change what the user saw.
   */
  async learn(input: MemoryLearnInput): Promise<void> {
    try {
      const settings = await this.store.getSettings()
      if (!settings.notesEnabled && !settings.historyEnabled) return

      const extractor = this.deps.extract ?? defaultExtractor
      const extraction = await extractor(input)
      if (!extraction) return

      const allowedIds = new Set(input.candidates.notes.map((n) => n.id))
      const superseded = new Set<string>()
      for (const note of extraction.notes) {
        for (const id of note.supersedes ?? []) {
          if (allowedIds.has(id)) superseded.add(id)
        }
      }
      // Delete before insert: a replaced preference must not survive beside
      // its replacement, and the extractor's replacement is the newer fact.
      for (const id of superseded) {
        await this.store.deleteNote(id)
      }

      if (settings.notesEnabled) {
        for (const note of extraction.notes.slice(0, 5)) {
          await this.store.addNote({
            text: note.text,
            kind: note.kind,
            source: 'auto',
            conversationId: input.conversationId,
          })
        }
      }

      if (settings.historyEnabled && extraction.summary) {
        await this.store.upsertSummary({
          conversationId: input.conversationId,
          summary: extraction.summary,
          topics: extraction.topics ?? [],
        })
      }
    } catch (error) {
      logger.warn('Memory learning failed', {
        conversationId: input.conversationId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
