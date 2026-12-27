import { waitForLoad } from '@roo/browser-core/core/navigation'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { probeCommitTarget, runLedgeredCall } from '../tools/act-commit-guard'
import type { ToolContext } from '../tools/framework'
import { formatDialogNote, pageUiOf, raceDialog } from '../tools/page-ui-notes'
import { selectInControl } from '../tools/select-widget'
import type { CachedAction } from './cached-action'
import { captureLocator, type LocatorBundle, liveIdentity } from './locator'
import {
  type LocateStrategy,
  type ReplayDriver,
  ReplayRefusedError,
} from './replay'
import { LIVE_ROW_FN, type LiveRow, rowTargetsExpression } from './row'

/**
 * ReplayDriver over a live page through CDP. Targets are looked up in the
 * page's main document (cross-site frames are out of reach of a selector
 * evaluated there) and actions go through the same Input layer `act` uses,
 * so a replayed click is the same trusted mouse event an agent's click is.
 * With an action ledger, a step that orders, pays, sends or deletes is written
 * down like an act call, and one this conversation already did is refused.
 */

const MAX_CANDIDATES = 5
const OBJECT_GROUP = 'roo-action-replay'
/** How long one settle waits for a load an action started before moving on. */
const SETTLE_LOAD_MS = 10_000
const SETTLE_START_MS = 150

/** Resolves the document or shadow root the element was recorded in. */
function rootExpression(bundle: LocatorBundle): string {
  if (!bundle.rootPath?.length) return 'document'
  return `(function(){
    var root=document,steps=${JSON.stringify(bundle.rootPath)};
    for(var i=0;i<steps.length;i++){
      var step=steps[i];
      if(!step||!step.css)return null;
      var el=null;
      try{el=root.querySelector(step.css)}catch(e){return null}
      if(!el)return null;
      if(step.kind==='shadow')root=el.shadowRoot;
      else{try{root=el.contentDocument}catch(e){root=null}}
      if(!root)return null;
    }
    return root;
  })()`
}

/** Finds elements for one strategy in the page; returns an array object. */
function candidateExpression(
  bundle: LocatorBundle,
  strategy: LocateStrategy,
): string {
  const max = MAX_CANDIDATES
  const root = rootExpression(bundle)
  if (strategy === 'css') {
    return `(function(){try{var root=${root};if(!root)return [];return Array.prototype.slice.call(root.querySelectorAll(${JSON.stringify(bundle.css)}),0,${max})}catch(e){return []}})()`
  }
  if (strategy === 'xpath') {
    return `(function(){try{var root=${root};if(!root)return [];var doc=root.ownerDocument||root;var r=doc.evaluate(${JSON.stringify(bundle.xpath)},root,null,XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,null),out=[];for(var i=0;i<r.snapshotLength&&out.length<${max};i++){var n=r.snapshotItem(i);if(n&&n.nodeType===1)out.push(n)}return out}catch(e){return []}})()`
  }
  // Text: the deepest elements whose visible text is exactly the recorded text.
  return `(function(){var root=${root};if(!root)return [];
    var want=${JSON.stringify((bundle.text ?? '').replace(/\s+/g, ' ').trim())};
    var tag=${JSON.stringify(bundle.tag ?? '')};
    var all=root.querySelectorAll(tag||'a,button,input,select,textarea,label,summary,option,li,td,th,span,div,p,h1,h2,h3,h4,[role]');
    var out=[];for(var i=0;i<all.length&&out.length<${max * 4};i++){var el=all[i];
      var t=(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();if(t===want)out.push(el)}
    out=out.filter(function(el){return !out.some(function(o){return o!==el&&el.contains(o)})});
    return out.slice(0,${max})})()`
}

async function elementsFrom(
  session: ProtocolApi,
  expression: string,
): Promise<number[]> {
  return (await elementsAndRows(session, expression)).map(({ id }) => id)
}

/** The elements of an array in the page, each with its number in `rows`. */
async function elementsAndRows(
  session: ProtocolApi,
  expression: string,
): Promise<{ id: number; row: number }[]> {
  const evaluated = await session.Runtime.evaluate({
    expression,
    objectGroup: OBJECT_GROUP,
  })
  const arrayId = evaluated.result?.objectId
  if (!arrayId) return []
  try {
    const props = await session.Runtime.getProperties({
      objectId: arrayId,
      ownProperties: true,
    })
    const rows = String(
      props.result?.find((prop) => prop.name === 'rows')?.value?.value ?? '',
    ).split(',')
    const found: { id: number; row: number }[] = []
    for (const prop of props.result ?? []) {
      if (!/^\d+$/.test(prop.name)) continue
      const objectId = prop.value?.objectId
      if (!objectId) continue
      const described = await session.DOM.describeNode({ objectId })
      const id = described.node?.backendNodeId
      if (typeof id === 'number') {
        found.push({ id, row: Number(rows[Number(prop.name)] ?? 0) })
      }
    }
    return found
  } finally {
    await session.Runtime.releaseObjectGroup({
      objectGroup: OBJECT_GROUP,
    }).catch(() => {})
  }
}

export function createCdpReplayDriver(
  session: BrowserSession,
  pageId: number,
  options: {
    /** The replaying tool call; its ledger notes the steps that commit. */
    call?: ToolContext
    /** Takes what the model must hear about a step that ran. */
    onNotice?: (notice: string) => void
  } = {},
): ReplayDriver {
  const { call, onNotice } = options
  const signal = call?.signal
  const pageSession = async () =>
    (await session.pages.getSession(pageId)).session
  const input = () => session.input(pageId)

  const currentUrl = async () => {
    const evaluated = await (await pageSession()).Runtime.evaluate({
      expression: 'location.href',
      returnByValue: true,
    })
    const href = evaluated.result?.value
    return typeof href === 'string' ? href : session.pages.getInfo(pageId)?.url
  }
  const act = async (action: CachedAction, backendNodeId?: number) => {
    const id = backendNodeId as number
    switch (action.kind) {
      case 'navigate':
        await session.nav(pageId).goto(action.url ?? 'about:blank', { signal })
        return
      case 'press':
        await input().press(action.key ?? '')
        return
      case 'type':
        await input().type(action.value ?? '')
        return
      case 'click':
        await input().clickBackendNode(id)
        return
      case 'fill':
        await input().fillBackendNode(id, action.value ?? '', {
          clear: !action.append,
        })
        return
      case 'select': {
        const outcome = await selectInControl(
          await pageSession(),
          { press: (key) => input().press(key) },
          id,
          action.value ?? '',
        )
        if (!outcome.ok) throw new Error(`${outcome.code}: ${outcome.message}`)
        return
      }
      case 'check':
        await input().checkBackendNode(id)
        return
      case 'uncheck':
        await input().uncheckBackendNode(id)
        return
      case 'hover':
        await input().hoverBackendNode(id)
        return
      case 'focus':
        if (!action.forKeys) {
          await input().focusBackendNode(id)
        } else if ((await input().focusBackendNodeForKeys(id)) === 'active') {
          throw new Error('this element does not take the keyboard any more')
        }
        return
    }
  }

  return {
    currentUrl,
    async candidates(bundle, strategy) {
      return elementsFrom(
        await pageSession(),
        candidateExpression(bundle, strategy),
      )
    },
    async identity(backendNodeId) {
      return liveIdentity(await pageSession(), backendNodeId).catch(
        () => undefined,
      )
    },
    async row(backendNodeId, css, wanted) {
      const page = await pageSession()
      // The action scrolls there anyway, and a long list may redraw its rows.
      await page.DOM.scrollIntoViewIfNeeded({ backendNodeId }).catch(() => {})
      const resolved = await page.DOM.resolveNode({ backendNodeId })
      const objectId = resolved.object?.objectId
      if (!objectId) throw new Error('Element is no longer in the page.')
      try {
        const result = await page.Runtime.callFunctionOn({
          functionDeclaration: LIVE_ROW_FN,
          objectId,
          returnByValue: true,
          arguments: [{ value: css ?? '' }, { value: wanted ?? '' }],
        })
        if (result.exceptionDetails)
          throw new Error('The row was not readable.')
        return (result.result?.value ?? { same: false }) as LiveRow
      } finally {
        await page.Runtime.releaseObject({ objectId }).catch(() => {})
      }
    },
    async rowTargets(bundle) {
      return elementsAndRows(
        await pageSession(),
        rowTargetsExpression(
          bundle.row ?? '',
          bundle.tag,
          bundle.text,
          rootExpression(bundle),
        ),
      )
    },
    async capture(backendNodeId, identity) {
      return captureLocator(
        await pageSession(),
        backendNodeId,
        await currentUrl(),
        identity,
      )
    },
    async perform(action, backendNodeId, onInput) {
      const ledger = call?.actionLedger
      const commit = ledger
        ? await probeCommitTarget(session, pageId, { ...action, backendNodeId })
        : undefined
      if (!call || !ledger || !commit) {
        onInput?.()
        return act(action, backendNodeId)
      }
      const ledgered = await runLedgeredCall(
        call,
        ledger,
        pageId,
        commit,
        { kind: action.kind },
        async (lastLook) => {
          await lastLook()
          onInput?.()
          const race = await raceDialog(pageUiOf(session), pageId, () =>
            act(action, backendNodeId),
          )
          const ran = race.kind === 'dialog' ? 'unconfirmed' : true
          return { value: undefined, ran }
        },
      )
      if ('refused' in ledgered) {
        const [first] = ledgered.refused.content
        throw new ReplayRefusedError(first?.type === 'text' ? first.text : '')
      }
      if (ledgered.notice) onNotice?.(ledgered.notice)
    },
    async settle() {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_START_MS))
      await waitForLoad(await pageSession(), {
        returnAfterMs: SETTLE_LOAD_MS,
        ...(signal && { signal }),
      })
    },
    pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    async untilDialog(work) {
      const race = await raceDialog(pageUiOf(session), pageId, work)
      return race.kind === 'dialog'
        ? { dialog: formatDialogNote(race.dialog) }
        : { value: race.value }
    },
  }
}
