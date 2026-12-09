/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * `storage_state`: save a page's signed-in state (cookies plus the origin's
 * localStorage and sessionStorage) and put it back later. The contents are
 * encrypted at rest (storage-state.ts) and never returned: the agent works
 * with ids, names, origins and counts only.
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  defineTool,
  errorResult,
  type ToolResult,
  textResult,
} from '@roo/browser-mcp/tools/framework'
import { z } from 'zod/v4'
import type { ServerToolFactory } from '../../api/services/mcp/server-tools'
import {
  captureStorageState,
  getStorageStateStore,
  restoreStorageState,
  type StorageStateInfo,
  type StorageStateStore,
} from './storage-state'

function describe(state: StorageStateInfo): string {
  return `${state.id}  "${state.name}"  ${state.origin}  saved ${new Date(state.createdAt).toISOString()}  (${state.cookieCount} cookies, ${state.localStorageCount} localStorage, ${state.sessionStorageCount} sessionStorage)`
}

interface StateArgs {
  page?: number
  name?: string
  id?: string
}

async function save(
  states: StorageStateStore,
  browser: BrowserSession,
  args: StateArgs,
): Promise<ToolResult> {
  if (args.page === undefined) {
    return errorResult('storage_state save: page is required.')
  }
  const payload = await captureStorageState(browser, args.page)
  const saved = await states.save(args.name ?? '', payload)
  return textResult(
    `Saved session ${saved.id} for ${saved.origin}: ${saved.cookieCount} cookies, ${saved.localStorageCount} localStorage and ${saved.sessionStorageCount} sessionStorage items, encrypted. Restore it with storage_state action="restore" id="${saved.id}".`,
    { state: saved },
  )
}

async function restore(
  states: StorageStateStore,
  browser: BrowserSession,
  args: StateArgs,
  signal?: AbortSignal,
): Promise<ToolResult> {
  if (args.page === undefined || !args.id) {
    return errorResult('storage_state restore: page and id are required.')
  }
  const { info, payload } = await states.load(args.id)
  const result = await restoreStorageState(browser, args.page, payload, signal)
  return textResult(
    `Restored "${info.name}" (${info.cookieCount} cookies, ${info.localStorageCount + info.sessionStorageCount} storage items) and loaded ${result.url}${result.stillLoading ? ' (still loading)' : ''}. Take a snapshot to see the page; old refs no longer apply.`,
    { page: args.page, id: info.id, url: result.url },
  )
}

export function createStorageStateToolFactory(
  store: () => StorageStateStore = getStorageStateStore,
): ServerToolFactory {
  return () =>
    defineTool({
      name: 'storage_state',
      description:
        "Save and restore a site session. `save` stores the page's cookies and its origin's localStorage/sessionStorage, encrypted, and returns an id (the contents are never shown). `restore` puts a saved session back into a page and loads its saved URL, e.g. to get signed in again or retry a flow from a known point. `list` and `delete` manage saved sessions. Restoring overwrites the site's current cookies; do it only for the user's own task.",
      input: z
        .object({
          action: z.enum(['save', 'restore', 'list', 'delete']),
          page: z
            .number()
            .int()
            .optional()
            .describe('save/restore: page id from `tabs`.'),
          name: z.string().max(80).optional().describe('save: a short name.'),
          id: z
            .string()
            .max(40)
            .optional()
            .describe('restore/delete: id from save or list.'),
        })
        .strict(),
      annotations: { title: 'Save or restore a site session' },
      handler: async (args, ctx) => {
        const states = store()
        try {
          switch (args.action) {
            case 'list': {
              const all = await states.list()
              return textResult(
                all.length
                  ? all.map(describe).join('\n')
                  : 'No saved sessions.',
                { states: all },
              )
            }
            case 'delete': {
              if (!args.id)
                return errorResult('storage_state delete: id is required.')
              const removed = await states.remove(args.id)
              return removed
                ? textResult(`Deleted saved session ${args.id}.`, {
                    id: args.id,
                  })
                : errorResult(
                    `storage_state delete: no saved session ${args.id}.`,
                  )
            }
            case 'save':
              return await save(states, ctx.session, args)
            case 'restore':
              return await restore(states, ctx.session, args, ctx.signal)
          }
        } catch (error) {
          return errorResult(
            `storage_state ${args.action}: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      },
    })
}
