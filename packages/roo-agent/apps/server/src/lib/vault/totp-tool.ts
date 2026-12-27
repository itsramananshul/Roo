/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * `totp_fill`: types the current two-factor code for the page's site into a
 * field, without the code ever appearing in the model's context.
 *
 * Off by default: the tool is only in the catalogue once the user turns
 * "Two-factor codes" on in Settings > Memory and saves a site's key there. A
 * code goes only to a page whose host is the saved site (or a subdomain of
 * it) over HTTPS, so a look-alike or plain-HTTP page gets nothing, and neither
 * does another site's frame inside the saved site's page, also when it takes the
 * keyboard. After filling, snapshots show the field as "[hidden one-time code]".
 */

import type { EnterOutcome } from '@roo/browser-core/core/input/enter-text'
import { hideValueInSnapshots } from '@roo/browser-core/core/snapshot/hidden-values'
import {
  defineTool,
  errorResult,
  textResult,
} from '@roo/browser-mcp/tools/framework'
import { z } from 'zod/v4'
import type { ServerToolFactory } from '../../api/services/mcp/server-tools'
import { getTotpStore, type TotpEntryInfo, type TotpStore } from './totp-store'

/** A one-time code is useless after a few periods; hide it a little longer. */
const HIDE_CODE_MS = 10 * 60_000
/** A code about to expire is skipped for the next one (a wait of under 5 s). */
const MIN_SECONDS_LEFT = 5

function pageHost(url: string): { host: string; secure: boolean } | null {
  try {
    const parsed = new URL(url)
    const local =
      parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
    return {
      host: parsed.hostname,
      secure:
        parsed.protocol === 'https:' || (local && parsed.protocol === 'http:'),
    }
  } catch {
    return null
  }
}

const SETTINGS_PLACE = 'Roo Settings > Memory > Two-factor codes'

/** The saved key for the page, or why there is none to use. */
export function chooseEntry(
  totpStore: TotpStore,
  url: string,
  label?: string,
): TotpEntryInfo | string {
  if (!totpStore.isEnabled()) {
    return `two-factor codes are turned off. The user can turn them on in ${SETTINGS_PLACE}.`
  }
  const page = pageHost(url)
  if (!page) return 'the page has no usable URL.'
  if (!page.secure) {
    return `${page.host} is not using HTTPS; codes are only filled on secure pages.`
  }
  const entries = totpStore.entriesFor(page.host)
  if (entries.length === 0) {
    return `no two-factor key is saved for ${page.host}. Ask the user to enter the code, or to save this site's setup key in ${SETTINGS_PLACE}.`
  }
  const wanted = label?.trim().toLowerCase()
  const matching = wanted
    ? entries.filter(
        (entry) =>
          entry.label?.toLowerCase() === wanted ||
          (wanted === '(no label)' && !entry.label),
      )
    : entries
  // entriesFor sorts the most specific site first.
  const best = matching.filter((entry) => entry.site === matching[0]?.site)
  const only = best.length === 1 ? best[0] : undefined
  if (only) return only
  const labels = entries
    .map((entry) => `"${entry.label ?? '(no label)'}"`)
    .join(', ')
  return best.length === 0
    ? `no saved key for ${page.host} has the label "${label}". Saved: ${labels}.`
    : `${page.host} has several saved keys; pass label, one of ${labels}.`
}

/** Why the field's own document, which may be an embedded frame, gets no code. */
function fieldRefusal(
  totpStore: TotpStore,
  entry: TotpEntryInfo,
  origin: string,
): string | undefined {
  const field = pageHost(origin)
  const sameSite =
    field?.secure &&
    totpStore.entriesFor(field.host).some(({ id }) => id === entry.id)
  if (sameSite) return undefined
  return `this field is in a part of the page that belongs to ${field ? origin : 'an unknown site'}, not to ${entry.site} over HTTPS, so no code was filled.`
}

/** What the browser answers when a page left while something was done in it. */
const PAGE_LEFT =
  /no node with given id|does not belong to the document|cannot find context|context was destroyed|target navigated or closed|session (closed|with given id)|not attached to an active page/i
const PAGE_MOVED =
  'the page moved on or took the field away before the whole code was in, so the code was not filled. Take a new snapshot to see where it is now.'

const NOT_HELD = {
  changed:
    'the code was not filled: the page changed or emptied the field while the code was entered. Take a new snapshot before you try again, as the page may have sent the code by itself.',
  'no focus':
    'the code was not filled: the page, or a frame in it, keeps the keyboard away from this field. Take a new snapshot and look at what is in the way.',
}

function notFilled(ref: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return errorResult(
    `totp_fill: could not fill ${ref}: ${PAGE_LEFT.test(message) ? PAGE_MOVED : message}`,
  )
}

/** The current code, or the next one when this one is about to expire. */
async function freshCode(
  totpStore: TotpStore,
  id: string,
): Promise<{ code: string; secondsLeft: number }> {
  const current = await totpStore.currentCode(id)
  if (current.secondsLeft >= MIN_SECONDS_LEFT) return current
  await new Promise((resolve) =>
    setTimeout(resolve, current.secondsLeft * 1000 + 250),
  )
  return await totpStore.currentCode(id)
}

export function createTotpToolFactory(
  store: () => TotpStore = getTotpStore,
): ServerToolFactory {
  return () => {
    if (!store().isEnabled()) return undefined
    return defineTool({
      name: 'totp_fill',
      description:
        'Type the current two-factor (authenticator app) code into a field when a site asks for one. Roo generates it from the key the user saved for this site in Settings and fills it directly; you never see the code. Use the ref of the code input from the latest snapshot, then submit the form. Only works on the saved site over HTTPS.',
      input: z
        .object({
          page: z.number().int().describe('Page id from `tabs`.'),
          ref: z
            .string()
            .min(1)
            .max(40)
            .describe(
              'Ref of the one-time code input from the latest snapshot.',
            ),
          label: z
            .string()
            .max(120)
            .optional()
            .describe(
              'Which saved key, when the site has several (labels are listed in the error).',
            ),
        })
        .strict(),
      annotations: { title: 'Fill two-factor code', destructiveHint: false },
      handler: async (args, ctx) => {
        const totpStore = store()
        const url = (await ctx.session.pages.refresh(args.page))?.url ?? ''
        const entry = chooseEntry(totpStore, url, args.label)
        if (typeof entry === 'string') return errorResult(`totp_fill: ${entry}`)
        const input = ctx.session.input(args.page)
        const checkSite = (origin: string) => {
          const refusal = fieldRefusal(totpStore, entry, origin)
          if (refusal) throw new Error(refusal)
        }
        try {
          checkSite(await input.originOf(args.ref))
        } catch (error) {
          return notFilled(args.ref, error)
        }
        let fresh: { code: string; secondsLeft: number }
        try {
          fresh = await freshCode(totpStore, entry.id)
        } catch (error) {
          return errorResult(
            `totp_fill: ${error instanceof Error ? error.message : 'the saved key could not be read'}`,
          )
        }
        hideValueInSnapshots(fresh.code, HIDE_CODE_MS)
        let outcome: EnterOutcome
        try {
          // The page may have gone to another site during the wait for the code.
          outcome = await input.fillCode(args.ref, fresh.code, checkSite)
        } catch (error) {
          return notFilled(args.ref, error)
        }
        if (outcome === 'changed' || outcome === 'no focus') {
          return notFilled(args.ref, NOT_HELD[outcome])
        }
        return textResult(
          `Filled the current ${entry.digits}-digit code for ${entry.site}${entry.label ? ` (${entry.label})` : ''} into ${args.ref}; it is valid for about ${fresh.secondsLeft} more seconds. The code is not shown. ${outcome === 'filled' ? 'Submit the form now.' : 'The page took the field away right after the last digit, so it may have sent the code by itself. Take a new snapshot to see.'}`,
          {
            page: args.page,
            ref: args.ref,
            site: entry.site,
            secondsLeft: fresh.secondsLeft,
          },
        )
      },
    })
  }
}
