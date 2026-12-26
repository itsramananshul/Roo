import type { CdpConnection, SessionId } from './connection'
import type { InputReport } from './tab-journal'

const WORLD = 'roo-page-reports'

/** What the script below says; `at` is the time by the page's clock. */
export type PageReport =
  /** The script runs. `used`: someone has clicked or typed here before. */
  | { type: 'ready'; at: number; used: boolean; main: boolean }
  | {
      type: InputReport['kind']
      at: number
      /** Only in the page's main frame. */
      x?: number
      y?: number
      link?: string
      onControl?: boolean
    }
  | {
      type: 'navigate'
      at: number
      url: string
      /** A real click or key on a link or a form did it. */
      direct: boolean
      /** The page asked to save the file. */
      save: boolean
    }

/**
 * Runs beside the page's own scripts, which can neither see nor change it.
 * Reports real clicks and keys (never which key), and what the page asks to
 * load. Scripts cannot make an event that is `isTrusted`.
 */
function reportScript(binding: string): string {
  return `(() => {
    const ending = new AbortController()
    const { signal } = ending
    let clicked
    globalThis[${JSON.stringify(controlOf(binding))}] = {
      end() {
        ending.abort()
        delete globalThis[${JSON.stringify(controlOf(binding))}]
        delete globalThis[${JSON.stringify(binding)}]
      },
      clicked() {
        const nodes = []
        for (let node = clicked?.deref(); node; node = node.parentNode ?? node.host) nodes.push(node)
        return nodes
      },
    }
    const CONTROL = 'a, area, button, input, select, textarea, label, summary, option, [role=button], [role=link], [role=menuitem], [role=option], [role=tab], [onclick]'
    const send = (type, more) => {
      try {
        globalThis[${JSON.stringify(binding)}]?.(JSON.stringify({ type, at: Date.now(), ...more }))
      } catch {}
    }
    const isMain = window === top
    const input = (event) => {
      if (!event.isTrusted) return
      const isMenu = event.type === 'contextmenu'
      const more = {}
      if (event.type === 'click' || isMenu) {
        const path = event.composedPath()
        const isLink = (node) => node.href && node.matches?.('a, area')
        const link = path.find(isLink)?.href ?? (isMenu ? path[0]?.currentSrc : undefined)
        if (link) more.link = String(link)
        clicked = path[0] && new WeakRef(path[0])
        const node = path.find((entry) => entry.nodeType === 1)
        more.onControl = !!node && (
          path.some((entry) => entry.matches?.(CONTROL)) || getComputedStyle(node).cursor === 'pointer'
        )
      }
      send(event.type, {
        ...(isMain && 'clientX' in event && { x: event.clientX, y: event.clientY }),
        ...more,
      })
    }
    for (const type of ['pointerdown', 'pointerup', 'click', 'contextmenu', 'keydown', 'keyup']) {
      addEventListener(type, input, { capture: true, passive: true, signal })
    }
    globalThis.navigation?.addEventListener('navigate', (event) => {
      if (event.hashChange || event.destination.sameDocument) return
      send('navigate', {
        url: event.destination.url,
        direct: event.userInitiated,
        save: event.downloadRequest !== null,
      })
    }, { signal })
    send('ready', { used: navigator.userActivation?.hasBeenActive ?? true, main: isMain })
  })()`
}

/** Where the script can be reached from here, in its own world only. */
function controlOf(binding: string): string {
  return `${binding}_control`
}

/** What a click has to reach to be more than a click on nothing. */
const ANSWERS_CLICKS =
  /^(click|dblclick|auxclick|mousedown|mouseup|pointerdown|pointerup|touchstart|touchend|submit|change|input)$/

/** One run of the script in all documents of a session. */
interface Reporting {
  sessionId: SessionId
  /** The documents it runs in. */
  contexts: Set<number>
  hasEnded: boolean
}

/** Has pages tell what is done in them; one per browser connection. */
export class PageReports {
  private readonly running = new Map<string, Reporting>()

  constructor(
    private readonly connection: CdpConnection,
    onReport: (
      report: PageReport,
      sessionId: SessionId,
      document: string,
    ) => void,
  ) {
    connection.onSessionEvent?.('Runtime.bindingCalled', (raw, sessionId) => {
      const { name, payload, executionContextId } = raw as {
        name: string
        payload: string
        executionContextId: number
      }
      const reporting = this.running.get(name)
      if (!reporting) return
      reporting.contexts.add(executionContextId)
      if (reporting.hasEnded) {
        // A document that was just being made when the reports ended.
        void this.endIn(name, reporting)
        return
      }
      onReport(
        JSON.parse(payload) as PageReport,
        sessionId,
        `${sessionId}:${executionContextId}`,
      )
    })
  }

  /**
   * Starts the reports of one page session, or of one frame with a session
   * of its own, now and for every later document. Returns how to end them:
   * then no script and no listener is left in any of the documents.
   */
  async start(sessionId: SessionId): Promise<() => Promise<void>> {
    const { Page, Runtime } = this.connection.session(sessionId)
    // A name of its own each time: the script of an earlier start may still
    // be in the page, and would report everything a second time.
    const binding = `__roo_${crypto.randomUUID().replaceAll('-', '')}`
    const reporting = {
      sessionId,
      contexts: new Set<number>(),
      hasEnded: false,
    }
    this.running.set(binding, reporting)
    await Promise.all([Page.enable(), Runtime.enable()])
    await Runtime.addBinding({ name: binding, executionContextName: WORLD })
    const { identifier } = await Page.addScriptToEvaluateOnNewDocument({
      source: reportScript(binding),
      worldName: WORLD,
      runImmediately: true,
    })
    return async () => {
      if (reporting.hasEnded) return
      reporting.hasEnded = true
      // The page may be gone by now.
      await Page.removeScriptToEvaluateOnNewDocument({ identifier }).catch(
        () => {},
      )
      await this.endIn(binding, reporting)
      await Runtime.removeBinding({ name: binding }).catch(() => {})
      this.running.delete(binding)
    }
  }

  private async endIn(
    binding: string,
    { sessionId, contexts }: Reporting,
  ): Promise<void> {
    const { Runtime } = this.connection.session(sessionId)
    const expression = `globalThis[${JSON.stringify(controlOf(binding))}]?.end()`
    const ends = [...contexts].map((contextId) =>
      Runtime.evaluate({ expression, contextId }).catch(() => {}),
    )
    contexts.clear()
    await Promise.all(ends)
  }

  /**
   * Whether the last click in a document reached anything that could answer
   * it: a link, a form, or a listener of the page.
   */
  async didClickReachAnything(document: string): Promise<boolean> {
    const [sessionId, context] = splitDocument(document)
    const entry = [...this.running].find(
      ([, { sessionId: id, contexts }]) =>
        id === sessionId && contexts.has(context),
    )
    if (!entry) return false
    const { Runtime, DOM, DOMDebugger } = this.connection.session(sessionId)
    const objectGroup = entry[0]
    try {
      const control = `globalThis[${JSON.stringify(controlOf(entry[0]))}]`
      const { result } = await Runtime.evaluate({
        expression: `${control}.clicked()`,
        contextId: context,
        objectGroup,
      })
      if (!result.objectId) return false
      const { result: nodes } = await Runtime.getProperties({
        objectId: result.objectId,
        ownProperties: true,
      })
      for (const { value } of nodes) {
        if (value?.subtype !== 'node' || !value.objectId) continue
        if (
          /^(a|area|form|label|select|summary)\b/.test(value.description ?? '')
        ) {
          return true
        }
        // Only the listeners of the world the node was looked up in are told,
        // and the page's own are not in the one of the script above.
        const { node } = await DOM.describeNode({ objectId: value.objectId })
        const { object } = await DOM.resolveNode({
          backendNodeId: node.backendNodeId,
          objectGroup,
        })
        if (!object.objectId) continue
        const { listeners } = await DOMDebugger.getEventListeners({
          objectId: object.objectId,
        })
        if (listeners.some(({ type }) => ANSWERS_CLICKS.test(type))) return true
      }
      return false
    } finally {
      Runtime.releaseObjectGroup({ objectGroup }).catch(() => {})
    }
  }

  /** Whether anybody has ever clicked or typed in the page of a session. */
  async wasUsed(sessionId: SessionId, frameId: string): Promise<boolean> {
    const { Page, Runtime } = this.connection.session(sessionId)
    const { executionContextId } = await Page.createIsolatedWorld({
      frameId,
      worldName: WORLD,
    })
    const { result } = await Runtime.evaluate({
      expression: 'navigator.userActivation?.hasBeenActive ?? true',
      contextId: executionContextId,
      returnByValue: true,
    })
    return result.value !== false
  }
}

function splitDocument(document: string): [SessionId, number] {
  const at = document.lastIndexOf(':')
  return [document.slice(0, at), Number(document.slice(at + 1))]
}
