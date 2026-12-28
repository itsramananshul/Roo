/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { ToolResult } from '@roo/browser-mcp/tools/framework'
import { actionCacheRecorder } from '../../../../lib/action-cache/action-cache-recorder'
import {
  hintUrl,
  type SiteRecipeRecorder,
  siteRecipeRecorder,
} from '../../../../lib/action-cache/site-recipes'
import type { BrowserToolEffect } from '../browser-tool-dispatch'

/**
 * Feeds a finished browser call of an ordinary chat run (native or ACP) into
 * the site recorder (lib/action-cache/site-recipes.ts), and adds the
 * matching-recipe hint to the first navigate or snapshot result on a site.
 * A playbook or scheduled recording in progress has its own cache, so it
 * gets no hint.
 */
export function createSiteRecipesEffect(
  recorder: SiteRecipeRecorder = siteRecipeRecorder,
): BrowserToolEffect {
  return async ({ call, result }) => {
    const conversationId = call.lease?.conversationId
    if (!conversationId || !recorder.isActive(conversationId)) return
    const observed = {
      toolName: call.tool.name,
      args: call.args,
      structured: result.structuredContent,
      isError: result.isError === true,
      readOnly: call.tool.annotations?.readOnlyHint === true,
    }
    recorder.observe(conversationId, observed)
    if (observed.isError || actionCacheRecorder.isRecording(conversationId)) {
      return
    }
    const url = hintUrl(
      observed,
      (page) => call.context.session.pages.getInfo(page)?.url,
    )
    const hint = await recorder.hint(
      conversationId,
      call.tool.name,
      url,
      call.context.fullAccess === true,
    )
    if (!hint) return
    return withHint(result, hint.text, hint.recipes)
  }
}

export const applySiteRecipes = createSiteRecipesEffect()

function withHint(
  result: ToolResult,
  text: string,
  recipes: ReadonlyArray<{ id: string; stepCount: number; summary: string }>,
): ToolResult {
  const structured =
    result.structuredContent &&
    typeof result.structuredContent === 'object' &&
    !Array.isArray(result.structuredContent)
      ? (result.structuredContent as Record<string, unknown>)
      : {}
  return {
    ...result,
    content: [...result.content, { type: 'text', text }],
    structuredContent: {
      ...structured,
      siteRecipes: recipes.map(({ id, stepCount, summary }) => ({
        id,
        stepCount,
        summary,
      })),
    },
  }
}
