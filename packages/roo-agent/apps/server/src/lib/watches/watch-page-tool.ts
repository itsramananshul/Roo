/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The `watch_page` agent tool: "watch this page and tell me what changed".
 *
 * Registered in SERVER_TOOL_FACTORIES (api/services/mcp/server-tools.ts), so
 * native and ACP agents both get it. It only creates the watch; the server's
 * PageWatchRunner takes the baseline on its next minute tick and the extension
 * notifies on later changes. Without a `url` it watches the active tab of the
 * conversation's browser context.
 */

import {
  defineTool,
  errorResult,
  textResult,
} from '@roo/browser-mcp/tools/framework'
import { z } from 'zod/v4'
import type { ServerToolFactory } from '../../api/services/mcp/server-tools'
import {
  DEFAULT_WATCH_INTERVAL_MINUTES,
  defaultWatchName,
  MAX_WATCH_INTERVAL_MINUTES,
  MAX_WATCH_NAME_CHARS,
  MAX_WATCH_SELECTOR_CHARS,
  MIN_WATCH_INTERVAL_MINUTES,
  normalizeWatchUrl,
} from './watch-input'
import { dbPageWatchStore, type PageWatchStore } from './watch-store'

export function createWatchPageToolFactory(
  store: PageWatchStore = dbPageWatchStore,
): ServerToolFactory {
  return (scope) =>
    defineTool({
      name: 'watch_page',
      description:
        'Watch a web page for changes and notify the user when its text changes. Checks run in the background through the user\'s browser, so logged-in pages work. Use when the user asks to watch, monitor or track a page ("tell me when this changes"). Defaults to the active tab.',
      input: z.object({
        url: z
          .string()
          .optional()
          .describe('The http(s) page to watch. Defaults to the active tab.'),
        name: z
          .string()
          .max(MAX_WATCH_NAME_CHARS)
          .optional()
          .describe('Short label shown in notifications, e.g. "Pricing page".'),
        selector: z
          .string()
          .max(MAX_WATCH_SELECTOR_CHARS)
          .optional()
          .describe(
            'CSS selector to watch only part of the page, e.g. "#price". Omit to watch the whole page.',
          ),
        intervalMinutes: z
          .number()
          .int()
          .min(MIN_WATCH_INTERVAL_MINUTES)
          .max(MAX_WATCH_INTERVAL_MINUTES)
          .optional()
          .describe(
            `Minutes between checks (default ${DEFAULT_WATCH_INTERVAL_MINUTES}).`,
          ),
      }),
      annotations: { title: 'Watch a page for changes' },
      handler: async (args) => {
        const raw = args.url ?? scope.getBrowserContext()?.activeTab?.url
        if (!raw) {
          return errorResult(
            'No url was given and there is no active tab to watch. Pass the url of the page to watch.',
          )
        }
        const url = normalizeWatchUrl(raw)
        if (!url) {
          return errorResult(
            `Only http(s) pages can be watched; "${raw}" is not one.`,
          )
        }
        const selector = args.selector?.trim() || null

        const existing = (await store.list()).find(
          (watch) => watch.url === url && watch.selector === selector,
        )
        if (existing) {
          const updated =
            (await store.update(existing.id, {
              enabled: true,
              ...(args.intervalMinutes !== undefined && {
                intervalMinutes: args.intervalMinutes,
              }),
              ...(args.name?.trim() && { name: args.name.trim() }),
            })) ?? existing
          return textResult(
            `Already watching ${url} as "${updated.name}" every ${updated.intervalMinutes} min. The user is notified when it changes.`,
            { watchId: updated.id, created: false },
          )
        }

        const watch = await store.create({
          url,
          name: args.name?.trim() || defaultWatchName(url),
          selector,
          intervalMinutes:
            args.intervalMinutes ?? DEFAULT_WATCH_INTERVAL_MINUTES,
        })
        return textResult(
          `Now watching ${url}${selector ? ` (${selector})` : ''} as "${watch.name}", checked every ${watch.intervalMinutes} min. The first check records a baseline; the user gets a notification when the text changes, and the history is under Scheduled Tasks → Watches.`,
          { watchId: watch.id, created: true },
        )
      },
    })
}
