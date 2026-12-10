import type { UIMessage } from 'ai'

type Part = UIMessage['parts'][number]
type ToolLike = {
  type: string
  toolCallId?: unknown
  toolName?: string
  state?: string
  input?: unknown
  errorText?: string
}

/** Text the server gives a saved tool call that never got its result. */
const INTERRUPTED_PREFIX = 'Interrupted before this tool finished'

const STATE_RANK: Record<string, number> = {
  'input-streaming': 1,
  'input-available': 2,
  'approval-requested': 2,
  'output-denied': 3,
  'output-error': 3,
  'output-available': 4,
}

function isToolPart(part: Part): part is Part & ToolLike {
  return part.type === 'dynamic-tool' || part.type.startsWith('tool-')
}

function rank(part: ToolLike): number {
  const base = STATE_RANK[part.state ?? ''] ?? 0
  // An "interrupted" copy has no result: the other copy of the call wins.
  return part.errorText?.startsWith(INTERRUPTED_PREFIX) ? base - 0.5 : base
}

/**
 * One part per tool call. ACP chats saved before the stream announced each
 * call as dynamic from its start hold every call twice under one
 * toolCallId: a static `tool-<title>` part and a `dynamic-tool` part, one
 * of them closed as interrupted. The copy that got furthest (the one with
 * the real result) is kept, in the first copy's place. Saved data is not
 * rewritten; this applies where messages are shown. Returns the same array
 * when a message has no duplicates.
 */
export function mergeDuplicateToolParts(parts: Part[]): Part[] {
  let duplicates = false
  const seen = new Set<string>()
  for (const part of parts) {
    if (!isToolPart(part) || typeof part.toolCallId !== 'string') continue
    if (seen.has(part.toolCallId)) {
      duplicates = true
      break
    }
    seen.add(part.toolCallId)
  }
  if (!duplicates) return parts

  const out: Part[] = []
  const at = new Map<string, number>()
  for (const part of parts) {
    if (!isToolPart(part) || typeof part.toolCallId !== 'string') {
      out.push(part)
      continue
    }
    const index = at.get(part.toolCallId)
    if (index === undefined) {
      at.set(part.toolCallId, out.length)
      out.push(part)
      continue
    }
    const kept = out[index] as Part & ToolLike
    const best = rank(part) > rank(kept) ? part : kept
    const other = best === part ? kept : part
    const merged = { ...best } as ToolLike
    if (merged.input == null && other.input != null) merged.input = other.input
    out[index] = merged as Part
  }
  return out
}
