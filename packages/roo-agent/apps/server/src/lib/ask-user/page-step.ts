/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { probeChallenge, signInStep } from '@roo/browser-mcp/tools/challenge'
import type { ToolContext } from '@roo/browser-mcp/tools/framework'
import { isNamedSignIn } from '@roo/browser-mcp/tools/signed-in-tab'

/** What a page wants from the user, to tell the same step from the next one. */
export interface PageStep {
  key: string
  /** A check or a sign-in, which goes away once the user has done it. */
  isKnown: boolean
  /** Any step of a sign-in. */
  isSignIn: boolean
}

export async function pageStep(
  ctx: ToolContext,
  pageId: number,
): Promise<PageStep | undefined> {
  try {
    const { session, url: attachedUrl } =
      await ctx.session.pages.getSession(pageId)
    const info = ctx.session.pages.getInfo(pageId)
    const url = info?.url || attachedUrl
    const challenge = await probeChallenge(session, url)
    if (challenge) {
      return {
        key: `check ${challenge.provider}`,
        isKnown: true,
        isSignIn: false,
      }
    }
    const field = await signInStep(session)
    if (field) return { key: `sign-in ${field}`, isKnown: true, isSignIn: true }
    const { pathname } = new URL(url)
    const isSignIn = isNamedSignIn({ title: info?.title, url })
    return { key: `page ${pathname}`, isKnown: isSignIn, isSignIn }
  } catch {
    return undefined
  }
}
