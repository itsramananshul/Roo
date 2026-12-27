/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Agent tools over playbooks and per-site memory.
 *
 * These are server-tool factories (see api/services/mcp/server-tools.ts):
 * BrowserMcpModule appends them to the `/mcp` catalogue, so native agents and
 * ACP CLI agents get the same four tools. Each factory receives the calling
 * conversation's scope; `getBrowserContext()` is read lazily at call time
 * because the panel updates the active tab during a run.
 *
 * The scope type is declared structurally here so `lib/` does not import the
 * API layer.
 */

import {
  defineTool,
  errorResult,
  type ToolDefinition,
  textResult,
} from '@roo/browser-mcp/tools/framework'
import { PLAYBOOK_LIMITS } from '@roo/shared/constants/limits'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import { z } from 'zod/v4'
import {
  type ActionCacheRecorder,
  actionCacheRecorder,
  playbookScope,
} from '../action-cache/action-cache-recorder'
import {
  type ActionCacheStore,
  dbActionCacheStore,
} from '../action-cache/action-cache-store'
import { createPlaybookReplayTool } from '../action-cache/replay-tool'
import { describeSecret, detectSecret } from '../memory/credential-guard'
import { dbMemoryStore, type MemoryStore } from '../memory/memory-store'
import {
  dbPlaybookStore,
  type Playbook,
  PlaybookConflictError,
  PlaybookDomainError,
  type PlaybookStore,
} from './playbook-store'
import { displayHost, normalizeDomain } from './site-domain'

export interface PlaybookToolScope {
  conversationId?: string
  getBrowserContext: () => BrowserContext | undefined
  /**
   * Whether this chat may read memory notes and site rules: false when the
   * chat's memory switch is off or the chat is incognito. Unset means allowed.
   */
  memoryAllowed?: boolean
}

export interface PlaybookToolDeps {
  playbooks?: PlaybookStore
  memory?: Pick<MemoryStore, 'listSiteRules'>
  /** The deterministic action cache (lib/action-cache). */
  actionCache?: ActionCacheStore
  recorder?: ActionCacheRecorder
}

const MAX_LISTED = 100

function summaryLine(playbook: Playbook): string {
  const where = playbook.domain ? ` [${playbook.domain}]` : ''
  const description = playbook.description ? ` — ${playbook.description}` : ''
  return `- ${playbook.name} (${playbook.kind}${where})${description}`
}

function publicPlaybook(playbook: Playbook) {
  return {
    id: playbook.id,
    name: playbook.name,
    kind: playbook.kind,
    domain: playbook.domain,
    description: playbook.description,
    useCount: playbook.useCount,
  }
}

export function createPlaybookListTool(
  _scope: PlaybookToolScope,
  deps: PlaybookToolDeps = {},
): ToolDefinition {
  const store = deps.playbooks ?? dbPlaybookStore
  return defineTool({
    name: 'playbook_list',
    description:
      'List the saved playbooks: reusable skills (whole tasks the user recorded or you saved) and site playbooks (standing instructions for one website). Use playbook_run with a name to get the steps.',
    input: z
      .object({
        kind: z
          .enum(['skill', 'site'])
          .optional()
          .describe('Only list this kind.'),
      })
      .strict(),
    annotations: { title: 'List playbooks', readOnlyHint: true },
    handler: async (args) => {
      const playbooks = await store.list(args.kind ? { kind: args.kind } : {})
      if (!playbooks.length) {
        return textResult('No playbooks saved yet.', { playbooks: [] })
      }
      const shown = playbooks.slice(0, MAX_LISTED)
      const more =
        playbooks.length > shown.length
          ? `\n…and ${playbooks.length - shown.length} more.`
          : ''
      return textResult(`${shown.map(summaryLine).join('\n')}${more}`, {
        playbooks: shown.map(publicPlaybook),
      })
    },
  })
}

export function createPlaybookRunTool(
  scope: PlaybookToolScope,
  deps: PlaybookToolDeps = {},
): ToolDefinition {
  const store = deps.playbooks ?? dbPlaybookStore
  const actionCache = deps.actionCache ?? dbActionCacheStore
  const recorder = deps.recorder ?? actionCacheRecorder
  return defineTool({
    name: 'playbook_run',
    description:
      'Fetch a saved playbook by name (case-insensitive; a close name also matches) and return its steps. Use it whenever the user says "Run playbook <name>" or asks for a task they saved before. It returns the steps for you to carry out now with the browser tools. Adapt the steps to the current page; values shown as [redacted] were never stored, so ask the user or let them type those themselves.',
    input: z
      .object({
        name: z.string().min(1).max(200).describe('Playbook name.'),
        kind: z.enum(['skill', 'site']).optional(),
      })
      .strict(),
    annotations: { title: 'Run playbook', readOnlyHint: false },
    handler: async (args, ctx) => {
      // Of the request this call belongs to, never of a later one.
      const recording = ctx.signal?.aborted
        ? undefined
        : recorder.current(scope.conversationId)
      const found = await store.findByName(args.name, args.kind)
      if (!found) {
        const available = await store.list()
        const names = available
          .slice(0, 20)
          .map((playbook) => playbook.name)
          .join(', ')
        return errorResult(
          `No playbook named "${args.name}".${names ? ` Available: ${names}.` : ' None are saved yet.'}`,
        )
      }
      const { playbook, match } = found
      await store.recordUse(playbook.id)
      const header =
        match === 'fuzzy'
          ? `Closest match for "${args.name}": "${playbook.name}".`
          : `Playbook "${playbook.name}".`
      const where = playbook.domain ? `\nSite: ${playbook.domain}` : ''
      const description = playbook.description
        ? `\nPurpose: ${playbook.description}`
        : ''
      // A cached run replays without re-planning; without one, this run is
      // recorded so the next one can (see lib/action-cache).
      // Only a skill is a task: a site playbook is guidance for many tasks, so
      // what one run did there must not be repeated in the next.
      const cacheScope =
        playbook.kind === 'skill'
          ? playbookScope(playbook.id, playbook.steps)
          : undefined
      const cached = cacheScope
        ? (await actionCache.entries(cacheScope.scope, cacheScope.version))
            .length
        : 0
      if (cacheScope && !cached) recording?.begin(cacheScope)
      const cacheNote = cached
        ? `\n\nThis playbook has ${cached} cached actions. Call playbook_replay with name "${playbook.name}" and the page first; it runs them without re-planning and tells you if a step needs you.`
        : ''
      return textResult(
        `${header}${where}${description}${cacheNote}\n\nFollow these steps, adapting them to what the page shows now:\n\n${playbook.steps}`,
        {
          playbook: { ...publicPlaybook(playbook), steps: playbook.steps },
          match,
          cachedActions: cached,
        },
      )
    },
  })
}

export function createPlaybookSaveTool(
  scope: PlaybookToolScope,
  deps: PlaybookToolDeps = {},
): ToolDefinition {
  const store = deps.playbooks ?? dbPlaybookStore
  return defineTool({
    name: 'playbook_save',
    description:
      'Save a reusable playbook when the user asks you to remember how to do something. kind="skill" is a whole task, run later by name; kind="site" is standing guidance for one website (needs domain, e.g. "github.com") and is shown to you whenever you are on that site. Write steps as short numbered Markdown. Never include passwords, codes, keys or card numbers; write [ask the user] instead.',
    input: z
      .object({
        name: z.string().trim().min(1).max(120),
        description: z.string().trim().max(500).optional(),
        steps: z.string().trim().min(1).max(PLAYBOOK_LIMITS.STEPS_MAX_CHARS),
        kind: z.enum(['skill', 'site']).default('skill'),
        domain: z
          .string()
          .max(253)
          .optional()
          .describe(
            'Host for kind="site", e.g. "github.com". Defaults to the active tab.',
          ),
        replace: z
          .boolean()
          .optional()
          .describe('Overwrite an existing playbook with the same name.'),
      })
      .strict(),
    annotations: { title: 'Save playbook', readOnlyHint: false },
    handler: async (args) => {
      const secret = detectSecret(
        `${args.name}\n${args.description ?? ''}\n${args.steps}`,
      )
      if (secret) {
        return errorResult(
          `Not saved: the playbook contains what looks like ${describeSecret(secret)}. Replace it with [ask the user] and save again.`,
        )
      }
      const suppliedDomain = normalizeDomain(args.domain)
      const activeDomain =
        args.kind === 'site'
          ? displayHost(scope.getBrowserContext()?.activeTab?.url)
          : null
      const domain =
        args.kind === 'site' ? (suppliedDomain ?? activeDomain) : suppliedDomain
      const hasDomain = suppliedDomain != null
      try {
        const existing = args.replace
          ? await store.findByName(args.name, args.kind)
          : null
        const saved =
          existing?.match === 'exact'
            ? await store.update(existing.playbook.id, {
                description: args.description,
                steps: args.steps,
                ...(hasDomain && { domain }),
              })
            : await store.create({
                name: args.name,
                kind: args.kind,
                description: args.description,
                steps: args.steps,
                domain,
                sourceConversationId: scope.conversationId ?? null,
              })
        if (!saved) return errorResult('Not saved: the playbook disappeared.')
        return textResult(
          `Saved ${saved.kind} playbook "${saved.name}"${saved.domain ? ` for ${saved.domain}` : ''}.`,
          { playbook: publicPlaybook(saved) },
        )
      } catch (error) {
        if (error instanceof PlaybookConflictError) {
          return errorResult(
            `${error.message} Pass replace=true to overwrite it, or choose another name.`,
          )
        }
        if (error instanceof PlaybookDomainError) {
          return errorResult(error.message)
        }
        throw error
      }
    },
  })
}

export function createSiteNotesTool(
  scope: PlaybookToolScope,
  deps: PlaybookToolDeps = {},
): ToolDefinition {
  const store = deps.playbooks ?? dbPlaybookStore
  const memory = deps.memory ?? dbMemoryStore
  return defineTool({
    name: 'site_notes',
    description:
      "Show what is known about a website: its site playbooks and the user's standing rules for it. Defaults to the active tab's site; pass domain to ask about another.",
    input: z
      .object({
        domain: z
          .string()
          .max(253)
          .optional()
          .describe('Host such as "github.com". Defaults to the active tab.'),
      })
      .strict(),
    annotations: { title: 'Site notes', readOnlyHint: true },
    handler: async (args) => {
      const explicit = normalizeDomain(args.domain)
      if (args.domain && !explicit) {
        return errorResult(`"${args.domain}" is not a website host.`)
      }
      const url = explicit
        ? `https://${explicit}/`
        : scope.getBrowserContext()?.activeTab?.url
      const domain = explicit ?? displayHost(url)
      if (!url || !domain) {
        return errorResult(
          'No website is active. Pass domain, e.g. site_notes({ domain: "github.com" }).',
        )
      }
      const [playbooks, rules] = await Promise.all([
        store.siteEntriesForUrl(url),
        scope.memoryAllowed === false ? [] : memory.listSiteRules(url),
      ])
      if (!playbooks.length && !rules.length) {
        return textResult(`Nothing saved for ${domain}.`, {
          domain,
          playbooks: [],
          rules: [],
        })
      }
      const lines = [`Site knowledge for ${domain}:`]
      if (rules.length) {
        lines.push('', 'Rules:')
        for (const rule of rules) lines.push(`- ${rule.text}`)
      }
      for (const playbook of playbooks) {
        lines.push(
          '',
          `Playbook "${playbook.name}" (${playbook.domain}):`,
          playbook.steps,
        )
      }
      return textResult(lines.join('\n'), {
        domain,
        rules: rules.map((rule) => ({
          id: rule.id,
          text: rule.text,
          scope: rule.scope,
        })),
        playbooks: playbooks.map((playbook) => ({
          ...publicPlaybook(playbook),
          steps: playbook.steps,
        })),
      })
    },
  })
}

/** In SERVER_TOOL_FACTORIES order. */
export const PLAYBOOK_TOOL_FACTORIES: Array<
  (scope: PlaybookToolScope) => ToolDefinition
> = [
  (scope) => createPlaybookListTool(scope),
  (scope) => createPlaybookRunTool(scope),
  (scope) => createPlaybookSaveTool(scope),
  (scope) => createSiteNotesTool(scope),
  (scope) => createPlaybookReplayTool(scope),
]
