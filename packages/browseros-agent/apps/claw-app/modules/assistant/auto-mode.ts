/**
 * Picks Ask or Agent for a message so the person never has to choose a mode.
 *
 * Ask is read-only and answers questions about the page already in front of
 * the person. Agent can navigate, click and type in its own tabs. A message
 * that names a URL or asks the browser to do something therefore needs the
 * agent; everything else is a question and stays read-only.
 */

import type { AssistantMode } from './assistant.types'

// Actions that change or read some other page. "Summarize", "explain" and
// similar verbs are deliberately absent: Ask can answer those from the page
// context already attached to the message.
const ACTION =
  /\b(open|go to|navigate|visit|click|tap|press|type|fill|submit|install|uninstall|download|upload|buy|order|book|reserve|sign up|sign in|log in|login|log out|search (?:for|the web)|look up|find|compare|apply|send|delete|remove|create|make|change|update|set up|schedule|play|pause|scroll|reload|refresh|zoom|screenshot|take over|add to (?:cart|calendar)|share|post|comment|follow|subscribe|pay|checkout|register|enable|disable|turn (?:on|off))\b/i

const URL_LIKE =
  /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(?:com|org|net|io|dev|ai|co|app|edu|gov)\b/i

const QUESTION_START =
  /^(what|who|whom|whose|when|where|why|how|which|is|are|was|were|do|does|did|can|could|would|should|explain|summari[sz]e|describe|define|translate|tell me about)\b/i

export function inferMode(text: string): AssistantMode {
  const message = text.trim()
  if (!message) return 'ask'
  if (URL_LIKE.test(message)) return 'agent'
  if (ACTION.test(message)) return 'agent'
  if (QUESTION_START.test(message)) return 'ask'
  // A bare statement with no action and no question is still a question in
  // practice ("the price of this laptop"), so keep the read-only default.
  return 'ask'
}

export function agentForMode(
  mode: AssistantMode,
): 'browser-ask' | 'browser-agent' {
  return mode === 'agent' ? 'browser-agent' : 'browser-ask'
}
