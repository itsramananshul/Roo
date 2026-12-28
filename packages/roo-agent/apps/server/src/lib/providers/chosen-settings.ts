/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import { z } from 'zod'
import type { ProviderRow } from '../db/schema'

/**
 * Tells a setting the user chose from one an older form saved unasked.
 *
 * Up to 0.0.203 the form saved the effort "high" for every OpenAI-compatible
 * provider, and Roo never sent it. The same value can now be a real choice, so
 * a choice of it is noted in `custom_config`, a column that only coding agents
 * use otherwise. A row without the note keeps working as it did.
 */
const NoteSchema = z.object({ chosen: z.array(z.string()) })

type SettingsRow = Pick<ProviderRow, 'type' | 'reasoningEffort'>

function oldFormDefaults(row: SettingsRow): string[] {
  const names: string[] = []
  if (
    row.type === LLM_PROVIDERS.OPENAI_COMPATIBLE &&
    row.reasoningEffort === 'high'
  ) {
    names.push('reasoningEffort')
  }
  return names
}

function notedChoices(customConfig: string | null): string[] {
  if (!customConfig) return []
  try {
    return NoteSchema.parse(JSON.parse(customConfig)).chosen
  } catch {
    return []
  }
}

/** The settings of a stored row that the user chose; null for the others. */
export function chosenSettings(
  row: SettingsRow & Pick<ProviderRow, 'customConfig'>,
): Pick<ProviderRow, 'reasoningEffort'> {
  const noted = notedChoices(row.customConfig)
  const unasked = oldFormDefaults(row).filter((name) => !noted.includes(name))
  return {
    reasoningEffort: unasked.includes('reasoningEffort')
      ? null
      : row.reasoningEffort,
  }
}

/** The columns that store these settings as chosen; absent means not chosen. */
export function chosenSettingsColumns(input: {
  type: string
  reasoningEffort?: string | null
}): Pick<ProviderRow, 'reasoningEffort' | 'customConfig'> {
  const columns = { reasoningEffort: input.reasoningEffort || null }
  const chosen = oldFormDefaults({ type: input.type, ...columns })
  return {
    ...columns,
    customConfig: chosen.length > 0 ? JSON.stringify({ chosen }) : null,
  }
}
