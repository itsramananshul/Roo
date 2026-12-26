/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { StagedAttachment } from '@/lib/attachments'

/** What the side panel's composer holds that has not been sent. */
export interface ComposerDraft {
  input: string
  attachedTabs: chrome.tabs.Tab[]
  attachments: StagedAttachment[]
}

/**
 * Unsent drafts by conversation. The chat screen unmounts while the history
 * is shown, so its draft waits here for the way back. Memory only: it lives
 * as long as this panel does.
 */
const drafts = new Map<string, ComposerDraft>()

export function keepComposerDraft(
  conversationId: string,
  draft: ComposerDraft,
): void {
  if (draft.input || draft.attachments.length > 0) {
    drafts.set(conversationId, draft)
  } else {
    drafts.delete(conversationId)
  }
}

export function composerDraftOf(
  conversationId: string,
): ComposerDraft | undefined {
  return drafts.get(conversationId)
}
