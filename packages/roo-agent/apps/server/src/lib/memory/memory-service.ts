/**
 * @license
 * Copyright 2026 Roo contributors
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

import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import { LLM_PROVIDERS, type LLMConfig } from '@roo/shared/schemas/llm'
import { generateObject, jsonSchema, streamObject } from 'ai'
import { z } from 'zod'
import { resolveLLMConfig } from '../clients/llm/config'
import { createLLMProvider } from '../clients/llm/provider'
import type { ProviderRow } from '../db/schema'
import { logger } from '../logger'
import {
  dbPlaybookStore,
  type PlaybookStore,
} from '../playbooks/playbook-store'
import { normalizeDomain } from '../playbooks/site-domain'
import { dbProviderStore } from '../providers/provider-store'
import { detectSecret, redactSecrets } from './credential-guard'
import {
  dbMemoryStore,
  MEMORY_NOTE_KINDS,
  type MemoryNote,
  type MemoryNoteKind,
  type MemoryRetrieval,
  type MemoryStore,
  type SitePlaybookContext,
} from './memory-store'

/** Most site playbooks one turn carries; the prompt block is char-bounded too. */
const MAX_TURN_SITE_PLAYBOOKS = 3

export const MemoryExtractionSchema = z.object({
  notes: z
    .array(
      z.object({
        text: z.string().trim().min(1).max(500),
        kind: z.enum(MEMORY_NOTE_KINDS),
        /**
         * Host a `site_rule` applies to ("github.com"). Ignored for other
         * kinds; when missing on a site rule, the active tab's host is used.
         */
        scope: z.string().trim().max(253).nullish(),
        /**
         * Ids of notes this one replaces. The extractor is told which existing
         * notes the turn retrieved and may only name those, so it cannot
         * delete a note it never saw.
         */
        supersedes: z.array(z.string()).max(5).nullish(),
      }),
    )
    .max(5),
  /**
   * Ids of existing notes the user's message revokes or contradicts with
   * nothing to store in their place ("keep going, don't stop" against a note
   * saying to stop). Only notes the turn was shown can be named.
   */
  retire: z.array(z.string()).max(5).nullish(),
  summary: z.string().trim().max(1200).nullish(),
  topics: z.array(z.string().trim().min(1).max(60)).max(8).nullish(),
})

export type MemoryExtraction = z.infer<typeof MemoryExtractionSchema>

/**
 * `MemoryExtractionSchema` as it is sent to a model. OpenAI's strict mode
 * refuses a schema with a property missing from `required`, so a value the
 * model leaves out is a null instead. Azure refuses length limits, so those
 * are said in words. The answer is still checked against the full schema.
 */
const EXTRACTION_JSON_SCHEMA = z.toJSONSchema(MemoryExtractionSchema, {
  target: 'draft-7',
  override: ({ jsonSchema: node }) => {
    if (node.properties) node.required = Object.keys(node.properties)
    if (node.maxLength)
      node.description = `At most ${node.maxLength} characters`
    if (node.maxItems) node.description = `At most ${node.maxItems} items`
    delete node.minLength
    delete node.maxLength
    delete node.maxItems
  },
})

const extractionOutput = jsonSchema<MemoryExtraction>(
  EXTRACTION_JSON_SCHEMA as Parameters<typeof jsonSchema>[0],
  {
    validate: (value) => {
      const parsed = MemoryExtractionSchema.safeParse(value)
      return parsed.success
        ? { success: true, value: parsed.data }
        : { success: false, error: parsed.error }
    },
  },
)

export interface MemoryLearnInput {
  conversationId: string
  userMessage: string
  assistantMessage: string
  /** The notes the turn was shown; the only legal `supersedes` targets. */
  candidates: MemoryRetrieval
  /** What is stored about this conversation so far; filled in by `learn`. */
  previousSummary?: string
}

export type MemoryExtractor = (
  input: MemoryLearnInput,
) => Promise<MemoryExtraction | null>

export interface MemoryServiceDeps {
  store?: MemoryStore
  rooId?: string
  /** Injectable so extraction has no network dependency in tests. */
  extract?: MemoryExtractor
  /** Source of site playbooks for the active tab's domain. */
  playbooks?: Pick<PlaybookStore, 'siteEntriesForUrl'>
  /**
   * Whether the conversation is still in history. Extraction is a slow model
   * call, so the user may have deleted the chat before its summary is ready.
   */
  conversationExists?: (conversationId: string) => Promise<boolean>
}

export interface MemoryServiceRetrieveOptions {
  /** URL of the active tab; selects site rules and site playbooks. */
  url?: string
}

// The schema is also written out in the prompt: OpenAI-compatible servers are
// only told to answer in JSON, not in which shape.
const EXTRACTION_SYSTEM_PROMPT = `You maintain the local, user-inspectable memory of a browser assistant.

Read the user message and the assistant reply, then decide what is worth remembering for future conversations. Store only standing information that will still matter later. Each note has a kind:
- fact: a durable fact about the user and their work
- preference: a stable preference or working style
- project: an ongoing project, goal or constraint, with its name and what it is about (for example "Working on the Q3 pricing page redesign with Maya")
- person: someone the user works or deals with, with their role or relationship and how to reach or address them when the user said so (for example "Maya Chen is the user's design lead")
- site_rule: a standing rule for one website, such as how the user wants it used or a quirk the user pointed out (for example "on github.com, open pull requests in the Files tab first"). Set \`scope\` to the site's host, lowercase without "www." (for example "github.com"). Leave \`scope\` empty only when the rule is about the page the user is currently on, which is given below.
- instruction: an explicit instruction from the user about how the assistant should behave in general (for example "remember that I prefer short answers")

Do not store:
- one-off page content, search results, or the details of a temporary task
- anything the user did not state about themselves or their work
- secrets or sensitive identifiers: passwords, API keys, tokens, one-time or verification codes, card or bank numbers, government ids, health conditions, precise home addresses (notes that look like secrets are discarded anyway)
- private details about other people beyond who they are to the user
- guesses or inferences the user never confirmed
- rules about when the assistant should stop, pause, wait, give up, retry or ask the user (for example "if you can't drag it, stop and tell me"): the user's chosen access mode decides that, so such a rule is never stored, whatever kind it would be
- an instruction tied to the current task or a situation in it; store an instruction only when the user says it applies from now on or in general ("always", "from now on", "remember")

When the user says to remember something, treat it as an explicit instruction and store it.

If a new note contradicts or replaces an existing note listed under "Existing notes", return the replacement and list the old note id in \`supersedes\`. Otherwise leave \`supersedes\` empty. If the user's message revokes or contradicts an existing note and there is nothing to store instead (for example "keep working, don't stop" against a note telling the assistant to stop), list that note's id in \`retire\`. Never invent ids.

Also return a two-to-three sentence summary of this conversation and a few topic words. The summary replaces the previous summary for this conversation, which may be supplied below. You only see the latest message, so carry over what the previous summary says about the rest of the conversation and add what is new; never return a summary of the latest message alone when there is a previous one. The same goes for the topic words.

Return no notes when nothing qualifies; an empty list is the normal case.

Answer with one JSON object and nothing else. It must match this JSON schema:
${JSON.stringify(EXTRACTION_JSON_SCHEMA)}`

const MEMORY_KIND_LABELS: Record<MemoryNoteKind, string> = {
  fact: 'fact',
  preference: 'preference',
  project: 'project',
  instruction: 'instruction',
  site_rule: 'site_rule',
  person: 'person',
}

/** Every note the turn saw, site rules included; the legal supersede targets. */
function candidateNotes(candidates: MemoryRetrieval) {
  return [...candidates.notes, ...(candidates.site?.rules ?? [])]
}

function buildExtractionPrompt(input: MemoryLearnInput): string {
  const notes = candidateNotes(input.candidates)
  const existing = notes.length
    ? notes
        .map(
          (note) =>
            `- id=${note.id} (${MEMORY_KIND_LABELS[note.kind]}${note.scope ? ` for ${note.scope}` : ''}) ${note.text}`,
        )
        .join('\n')
    : '(none retrieved)'

  return [
    `Current site: ${input.candidates.activeDomain ?? '(none)'}`,
    '',
    'Existing notes retrieved for this turn:',
    existing,
    '',
    'Previous summary of this conversation:',
    input.previousSummary ?? '(none)',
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
async function resolveMemoryProvider(rooId?: string): Promise<{
  model: ReturnType<typeof createLLMProvider>
  streamOnly: boolean
} | null> {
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
    rooId,
  )
  return {
    model: createLLMProvider(resolved),
    // The ChatGPT sign-in endpoint only ever answers with an event stream.
    streamOnly: resolved.provider === LLM_PROVIDERS.CHATGPT_PRO,
  }
}

async function extractWithProvider(
  input: MemoryLearnInput,
  rooId?: string,
): Promise<MemoryExtraction | null> {
  try {
    // Lazy so a fork with no LLM provider simply never learns, without
    // failing the turn or paying a provider lookup per run.
    const provider = await resolveMemoryProvider(rooId)
    if (!provider) return null

    const request = {
      model: provider.model,
      schema: extractionOutput,
      system: EXTRACTION_SYSTEM_PROMPT,
      prompt: buildExtractionPrompt(input),
      temperature: 0,
      abortSignal: AbortSignal.timeout(TIMEOUTS.MEMORY_EXTRACTION),
    }
    if (provider.streamOnly) {
      // A failure also rejects `object`, so the catch below reports it.
      const result = streamObject({ ...request, onError: () => {} })
      // The answer is only received while its stream is being read.
      await Array.fromAsync(result.partialObjectStream)
      return await result.object
    }
    return (await generateObject(request)).object
  } catch (error) {
    logger.debug('Memory extraction skipped', {
      message: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

type AcceptedNote = {
  note: MemoryExtraction['notes'][number]
  scope: string | null
}

const GIVING_UP =
  /\b(fail|fails|failed|failing|can'?t|cannot|unable|not able|blocked|stuck|doesn'?t work|does not work)\b/i
const STOPPING =
  /\b(stop|stops|pause|wait|give up|ask|report|tell|check with|don'?t retry|do not retry|without retrying|rather than retrying)\b/i

/** Kinds that tell the agent how to behave; facts about people stay. */
const BEHAVIOUR_KINDS: ReadonlySet<MemoryNoteKind> = new Set([
  'instruction',
  'preference',
  'site_rule',
])

/**
 * A rule telling the agent to stop, wait or ask when something fails. The
 * access mode decides that (agent/access-mode-rules.ts); a learned note like
 * this once made Full access stop at every failed click, in every chat.
 */
export function isStopOnFailureRule(note: {
  kind: MemoryNoteKind
  text: string
}): boolean {
  return (
    BEHAVIOUR_KINDS.has(note.kind) &&
    GIVING_UP.test(note.text) &&
    STOPPING.test(note.text)
  )
}

/** Learned stop-on-failure rules never reach a prompt; the user's own do. */
function shownToAgent(note: MemoryNote): boolean {
  return note.source !== 'auto' || !isStopOnFailureRule(note)
}

/**
 * The extracted notes that may be stored. The prompt already forbids secrets;
 * this is the guarantee. A rejected note is dropped (and only its kind
 * logged, since its text is the secret), and it cannot supersede anything: an
 * old note must never be deleted in favour of a replacement that is then
 * refused. A site rule takes its own host, else the active tab's.
 */
function acceptExtractedNotes(
  extraction: MemoryExtraction,
  input: MemoryLearnInput,
): AcceptedNote[] {
  const accepted: AcceptedNote[] = []
  for (const note of extraction.notes) {
    if (isStopOnFailureRule(note)) {
      logger.debug('Memory note discarded: stop-on-failure rule', {
        conversationId: input.conversationId,
        kind: note.kind,
      })
      continue
    }
    const secret = detectSecret(note.text)
    if (secret) {
      logger.debug('Memory note discarded by credential guard', {
        conversationId: input.conversationId,
        secretKind: secret,
      })
      continue
    }
    let scope: string | null = null
    if (note.kind === 'site_rule') {
      scope =
        normalizeDomain(note.scope) ??
        normalizeDomain(input.candidates.activeDomain)
      // A site rule with no site would never be retrieved again.
      if (!scope) continue
    }
    accepted.push({ note, scope })
  }
  return accepted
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

  /**
   * What the next turn should see. Never throws on a read failure.
   *
   * With the active tab's URL, the result also carries that site's standing
   * knowledge: `site_rule` notes from the store plus site playbooks. Both
   * native and ACP turns pass this through `formatUserMessage`, so this is
   * the one place site knowledge enters a prompt.
   */
  async retrieve(
    query: string,
    conversationId: string,
    options: MemoryServiceRetrieveOptions = {},
  ): Promise<MemoryRetrieval> {
    try {
      const retrieval = await this.store.retrieve(conversationId, query, {
        url: options.url,
      })
      // Learned before the extractor refused them: never shown to the agent.
      // A note the user wrote themselves is theirs to keep.
      retrieval.notes = retrieval.notes.filter(shownToAgent)
      if (retrieval.site) {
        retrieval.site.rules = retrieval.site.rules.filter(shownToAgent)
      }
      const playbooks = await this.sitePlaybooks(options.url)
      if (playbooks.length && retrieval.activeDomain) {
        retrieval.site = {
          domain: retrieval.site?.domain ?? retrieval.activeDomain,
          rules: retrieval.site?.rules ?? [],
          playbooks,
        }
      }
      const usedIds = candidateNotes(retrieval).map((note) => note.id)
      if (usedIds.length) {
        await this.store.markNotesUsed(usedIds)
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

  private async conversationStillExists(id: string): Promise<boolean> {
    return this.deps.conversationExists?.(id) ?? true
  }

  private async sitePlaybooks(url?: string): Promise<SitePlaybookContext[]> {
    if (!url) return []
    try {
      const source = this.deps.playbooks ?? dbPlaybookStore
      const entries = await source.siteEntriesForUrl(url)
      return entries.slice(0, MAX_TURN_SITE_PLAYBOOKS).map((entry) => ({
        name: entry.name,
        description: entry.description,
        steps: entry.steps,
      }))
    } catch (error) {
      // Playbooks are an optional extra on a turn; the notes still count.
      logger.warn('Site playbook lookup failed', {
        message: error instanceof Error ? error.message : String(error),
      })
      return []
    }
  }

  /**
   * Applies what a finished turn taught. Runs after the answer has already
   * streamed and persisted, so nothing here can change what the user saw.
   */
  async learn(input: MemoryLearnInput): Promise<void> {
    try {
      const before = await this.store.getSettings()
      if (!before.notesEnabled && !before.historyEnabled) return

      const previous = before.historyEnabled
        ? await this.store.getSummary(input.conversationId)
        : null
      const request = { ...input, previousSummary: previous?.summary }
      const extraction = this.deps.extract
        ? await this.deps.extract(request)
        : await extractWithProvider(request, this.deps.rooId)
      if (!extraction) return

      // The model call can take a while; a switch the user turned off meanwhile
      // counts for this turn too.
      const now = await this.store.getSettings()
      const settings = {
        notesEnabled: before.notesEnabled && now.notesEnabled,
        historyEnabled: before.historyEnabled && now.historyEnabled,
      }

      const accepted = acceptExtractedNotes(extraction, input)

      const allowedIds = new Set(
        candidateNotes(input.candidates).map((n) => n.id),
      )
      const superseded = new Set<string>()
      for (const { note } of accepted) {
        for (const id of note.supersedes ?? []) {
          if (allowedIds.has(id)) superseded.add(id)
        }
      }
      // A revoked note goes even with nothing to store in its place.
      for (const id of extraction.retire ?? []) {
        if (allowedIds.has(id)) superseded.add(id)
      }
      if (settings.notesEnabled) {
        // Delete before insert: a replaced preference must not survive beside
        // its replacement, and the extractor's replacement is the newer fact.
        // Only when notes are on: with learning off nothing replaces it.
        for (const id of superseded) {
          await this.store.deleteNote(id)
        }
        for (const { note, scope } of accepted.slice(0, 5)) {
          await this.store.addNote({
            text: note.text,
            kind: note.kind,
            source: 'auto',
            conversationId: input.conversationId,
            scope,
          })
        }
      }

      if (
        settings.historyEnabled &&
        extraction.summary &&
        (await this.conversationStillExists(input.conversationId))
      ) {
        await this.store.upsertSummary({
          conversationId: input.conversationId,
          // Summaries are free text; redact rather than drop them.
          summary: redactSecrets(extraction.summary),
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
