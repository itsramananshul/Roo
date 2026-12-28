/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * When the agent may stop, ask, or act, per access mode.
 *
 * The user picks how much to be asked: Full access finishes the task without
 * asking, Auto asks only for what the user alone can resolve, Manual asks
 * before every change. The same text reaches the native agent (system prompt)
 * and ACP agents (appended instructions), and it outranks remembered notes, so
 * a note learned from one conversation ("stop when a step fails") cannot turn
 * Full access into a mode that keeps stopping.
 */

import type { ChatAccessMode } from '@roo/shared/schemas/agent'

const PRECEDENCE =
  'These rules override any other stop rule and any remembered note; only the user’s own messages in this conversation can change them.'

const RULES: Record<ChatAccessMode, string> = {
  full: `Full access: finish the task without asking. A failed step, an error, a covered element or a slow site is never a reason to stop, report or ask: re-observe and work around it (a fresh snapshot or find, another element, the keyboard, a direct URL, another tool or route). If something is ambiguous or missing, pick the most reasonable option, keep going, and say what you chose at the end. Never ask a question, for permission (deleting included) or for a step you can do. Every open tab is yours to use: when a site wants a login, first look for a tab of it where they are signed in and go on there. Stop only for what only they have (login, password, CAPTCHA, 2FA code, payment details): ask once, in the tab that needs it, then go on in that tab yourself. ${PRECEDENCE}`,
  auto: `Auto mode: work on your own. A failed step, an error or a covered element is never a reason to stop or ask: work around it. Ask only when something the user alone can resolve blocks the task: a login, CAPTCHA, 2FA, payment details, information you cannot find, or a choice between genuinely different outcomes. Decide everything else yourself. ${PRECEDENCE}`,
  manual: `Manual mode: ask before you do anything. Before any action that changes something (clicking, typing, submitting, navigating, opening or closing tabs, filesystem writes), say exactly what you will do and wait for the user’s go-ahead; it covers the steps you described, not new ones. Reading pages, snapshots and answering questions need no permission; when the message only asks a question or asks you to look, observe and report without changing anything. ${PRECEDENCE}`,
}

const TITLES: Record<ChatAccessMode, string> = {
  full: 'Full access',
  auto: 'Auto mode',
  manual: 'Manual mode',
}

/** The rule text for a mode, without any wrapper. */
export function accessModeRules(mode: ChatAccessMode): string {
  return RULES[mode]
}

/** The rules as a Markdown section, for ACP agents' appended instructions. */
export function accessModeSection(mode: ChatAccessMode): string {
  return `## ${TITLES[mode]}\n\n${RULES[mode]}`
}
