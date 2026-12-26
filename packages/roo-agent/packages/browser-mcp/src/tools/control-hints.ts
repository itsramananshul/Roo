/**
 * Gathers icon / row hints for the controls of one snapshot.
 *
 * `snapshot` and `find` call this after capture. It picks the refs that need
 * a hint (icon-only names, or a (role, name) pair seen more than once), then
 * per frame resolves them to JS objects and runs `ICON_HINT_COLLECTOR` over
 * all of them in ONE Runtime.callFunctionOn, so the DOM work is one batched
 * call per frame rather than one round trip per node. Hints are best-effort:
 * any failure leaves the snapshot unchanged.
 */

import type {
  Observer,
  SnapshotResult,
} from '@roo/browser-core/core/observer/observer'
import type { RefEntry } from '@roo/browser-core/core/snapshot/refs'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import {
  type ControlHintInput,
  ICON_HINT_COLLECTOR,
  iconHints,
  iconName,
  isIconOnlyName,
  markDuplicateNames,
} from './icon-hints'

/** Payload bound: hints for at most this many controls per snapshot. */
const MAX_HINTED_CONTROLS = 300
const OBJECT_GROUP = 'roo-control-hints'

export interface ControlHint {
  /** Compact model-facing hint, e.g. `icon:search; in:Red kettle`. */
  hint: string
  /** The icon's name on its own, for `find` scoring. */
  icon?: string
  /** Text of the row or card around the control, for `find` scoring. */
  container?: string
}

type Collected = Omit<ControlHintInput, 'role' | 'name' | 'duplicateName'>

/**
 * Applies the collector to every argument. `this` is only the call target;
 * the elements arrive as arguments so one call covers the whole frame.
 */
const BATCH_COLLECTOR = `function(){
  var collect=${ICON_HINT_COLLECTOR};
  var out=[];
  for(var i=0;i<arguments.length;i++){
    try{out.push(collect.call(arguments[i]))}catch(e){out.push(null)}
  }
  return out;
}`

/** ref → hint for the snapshot's controls that need one. */
export async function collectControlHints(
  observer: Pick<Observer, 'frameSession'>,
  snapshot: Pick<SnapshotResult, 'refs'>,
): Promise<Map<string, ControlHint>> {
  const hints = new Map<string, ControlHint>()
  const entries = [...snapshot.refs.byRef.values()]
  const candidates = markDuplicateNames(entries)
    .filter((entry) => entry.duplicateName || isIconOnlyName(entry.name))
    .slice(0, MAX_HINTED_CONTROLS)
  if (candidates.length === 0) return hints

  const byFrame = new Map<string | undefined, typeof candidates>()
  for (const entry of candidates) {
    const group = byFrame.get(entry.frameId) ?? []
    group.push(entry)
    byFrame.set(entry.frameId, group)
  }

  for (const [frameId, group] of byFrame) {
    let collected: Array<Collected | null>
    try {
      const session = await observer.frameSession(frameId)
      collected = await collectFrame(session, group)
    } catch {
      continue
    }
    group.forEach((entry, index) => {
      const input: ControlHintInput = {
        ...(collected[index] ?? {}),
        role: entry.role,
        name: entry.name,
        duplicateName: entry.duplicateName,
      }
      const hint = iconHints(input)
      if (!hint) return
      const icon = hint.startsWith('icon:') ? iconName(input) : undefined
      const container = input.containerText
      hints.set(entry.ref, {
        hint,
        ...(icon && { icon }),
        ...(container && { container }),
      })
    })
  }
  return hints
}

/** Collector output per entry (null where the node is gone), in `entries` order. */
async function collectFrame(
  session: ProtocolApi,
  entries: readonly RefEntry[],
): Promise<Array<Collected | null>> {
  try {
    // Resolution requests are pipelined over the socket, so this costs about
    // one round trip; the DOM reading itself happens in the single call below.
    const objectIds = await Promise.all(
      entries.map((entry) =>
        session.DOM.resolveNode({
          backendNodeId: entry.backendNodeId,
          objectGroup: OBJECT_GROUP,
        }).then(
          (resolved) => resolved.object?.objectId,
          () => undefined,
        ),
      ),
    )
    const live = objectIds.flatMap((objectId, index) =>
      objectId ? [{ objectId, index }] : [],
    )
    const target = live[0]
    if (!target) return entries.map(() => null)
    const result = await session.Runtime.callFunctionOn({
      functionDeclaration: BATCH_COLLECTOR,
      objectId: target.objectId,
      arguments: live.map(({ objectId }) => ({ objectId })),
      returnByValue: true,
      silent: true,
    })
    const values = (result.result?.value ?? []) as Array<Collected | null>
    const out: Array<Collected | null> = entries.map(() => null)
    live.forEach(({ index }, position) => {
      out[index] = values[position] ?? null
    })
    return out
  } finally {
    await session.Runtime.releaseObjectGroup({
      objectGroup: OBJECT_GROUP,
    }).catch(() => {})
  }
}
