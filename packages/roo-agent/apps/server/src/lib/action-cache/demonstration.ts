/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Saves a reviewed human demonstration as a playbook plus its action cache.
 *
 * The extension records a demonstration (routes/demo-recording.ts), shows the
 * steps for review, and posts back the steps the user kept. The Markdown the
 * playbook stores is the reviewed step labels, so a person reads exactly what
 * they approved; the cache is keyed to that Markdown, so the first run replays
 * the demonstration without a model and editing the playbook later
 * invalidates the cache. Everything passes the credential guard again here:
 * the client is never trusted to have redacted.
 */

import {
  type CachedAction,
  describeAction,
} from '@roo/browser-mcp/action-cache/cached-action'
import { describeSecret, detectSecret } from '../memory/credential-guard'
import type { Playbook, PlaybookStore } from '../playbooks/playbook-store'
import { displayHost } from '../playbooks/site-domain'
import { playbookScope, redactCachedAction } from './action-cache-recorder'
import type { ActionCacheStore } from './action-cache-store'

export interface DemonstrationStepInput {
  label?: string
  action: CachedAction
}

export interface SaveDemonstrationInput {
  name: string
  description?: string
  steps: DemonstrationStepInput[]
}

export class DemonstrationSecretError extends Error {}

/** Values that may be shown in a step label (the redacted action decides). */
function stepLabel(step: DemonstrationStepInput, action: CachedAction): string {
  const generated = describeAction(action)
  // A label the user edited stays theirs, unless the value behind it was
  // redacted: then the generated label (with [ask the user]) wins so the
  // secret cannot survive in the text.
  if (action.secret || !step.label?.trim()) return generated
  return step.label.replace(/\s+/g, ' ').trim().slice(0, 300)
}

/** Markdown for the playbook: where it starts, then the numbered steps. */
export function demonstrationMarkdown(
  steps: ReadonlyArray<{ label: string; action: CachedAction }>,
): string {
  const start = steps.find((step) => step.action.kind === 'navigate')?.action
    .url
  const host = displayHost(start)
  const lines = [
    `Recorded from a demonstration${host ? ` on ${host}` : ''}.`,
    '',
    ...steps.map((step, index) => `${index + 1}. ${step.label}`),
  ]
  return lines.join('\n')
}

export async function saveDemonstration(
  input: SaveDemonstrationInput,
  deps: {
    playbooks: Pick<PlaybookStore, 'create' | 'uniqueName'>
    cache: Pick<ActionCacheStore, 'replaceScope'>
  },
): Promise<Playbook> {
  const steps = input.steps.map((step) => {
    const action = redactCachedAction(step.action)
    return { action, label: stepLabel(step, action) }
  })
  const markdown = demonstrationMarkdown(steps)
  const secret = detectSecret(
    `${input.name}\n${input.description ?? ''}\n${markdown}`,
  )
  if (secret) {
    throw new DemonstrationSecretError(
      `A step contains what looks like ${describeSecret(secret)}. Remove it or replace it with [ask the user].`,
    )
  }
  const playbook = await deps.playbooks.create({
    name: await deps.playbooks.uniqueName(input.name, 'skill'),
    kind: 'skill',
    description: input.description ?? '',
    steps: markdown,
  })
  const scope = playbookScope(playbook.id, playbook.steps)
  await deps.cache.replaceScope(
    scope.scope,
    scope.version,
    steps.map((step) => step.action),
  )
  return playbook
}
