/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { ToolResult } from '@roo/browser-mcp/tools/framework'
import { actionCacheRecorder } from '../../../../lib/action-cache/action-cache-recorder'
import type { BrowserToolEffect } from '../browser-tool-dispatch'

/**
 * Records a finished browser action into the action cache while the
 * conversation runs a playbook or scheduled task (see
 * lib/action-cache/action-cache-recorder.ts), and marks the result so the run
 * timeline can show the step was done by the model: `[cache model]` in the
 * text and `actionCache` in structured content.
 */
export const applyActionCache: BrowserToolEffect = async ({ call, result }) => {
  const conversationId = call.lease?.conversationId
  if (!conversationId || !actionCacheRecorder.isRecording(conversationId)) {
    return
  }
  const written = await actionCacheRecorder.observe(conversationId, {
    toolName: call.tool.name,
    args: call.args,
    structured: result.structuredContent,
    isError: result.isError === true,
  })
  if (!written?.length) return
  return markRecorded(result, written)
}

function markRecorded(result: ToolResult, steps: number[]): ToolResult {
  const structured =
    result.structuredContent &&
    typeof result.structuredContent === 'object' &&
    !Array.isArray(result.structuredContent)
      ? (result.structuredContent as Record<string, unknown>)
      : {}
  const label = steps.map((step) => step + 1).join(', ')
  return {
    ...result,
    content: [
      ...result.content,
      { type: 'text', text: `[cache model] recorded as cached step ${label}` },
    ],
    structuredContent: {
      ...structured,
      actionCache: { status: 'model', steps },
    },
  }
}
