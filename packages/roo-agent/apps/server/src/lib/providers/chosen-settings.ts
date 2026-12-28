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
 * Up to 0.0.203 the form saved the temperature 0.2 for every provider and the
 * effort "high" for every OpenAI-compatible one, and Roo never sent them. The
 * same values can now be a real choice, so a choice of one is noted in
 * `custom_config`, a column that only coding agents use otherwise. A row
 * without the note keeps working as it did.
 */
const NoteSchema = z.object({ chosen: z.array(z.string()) })

/** Also what the column, which cannot be empty, holds when nothing is chosen. */
const OLD_FORM_TEMPERATURE = 0.2

type SettingsRow = Pick<ProviderRow, 'type' | 'temperature' | 'reasoningEffort'>

function oldFormDefaults(row: SettingsRow): string[] {
  const names: string[] = []
  if (row.temperature === OLD_FORM_TEMPERATURE) names.push('temperature')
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
): { temperature: number | null; reasoningEffort: string | null } {
  const noted = notedChoices(row.customConfig)
  const unasked = oldFormDefaults(row).filter((name) => !noted.includes(name))
  return {
    temperature: unasked.includes('temperature') ? null : row.temperature,
    reasoningEffort: unasked.includes('reasoningEffort')
      ? null
      : row.reasoningEffort,
  }
}

/** The columns that store these settings as chosen; absent means not chosen. */
export function chosenSettingsColumns(input: {
  type: string
  temperature?: number | null
  reasoningEffort?: string | null
}): Pick<ProviderRow, 'temperature' | 'reasoningEffort' | 'customConfig'> {
  const columns = {
    temperature: input.temperature ?? OLD_FORM_TEMPERATURE,
    reasoningEffort: input.reasoningEffort || null,
  }
  const chosen = oldFormDefaults({ type: input.type, ...columns }).filter(
    (name) => name !== 'temperature' || typeof input.temperature === 'number',
  )
  return {
    ...columns,
    customConfig: chosen.length > 0 ? JSON.stringify({ chosen }) : null,
  }
}
