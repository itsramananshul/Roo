import type { CdpConnection, SessionId } from './connection'
import type { InputReport } from './tab-journal'

const WORLD = 'roo-page-reports'

/** What the script below says; `at` is the time by the page's clock. */
export type PageReport =
  /** The script runs. `used`: someone has clicked or typed here before. */
  | { type: 'ready'; at: number; used: boolean }
  | {
      type: InputReport['kind']
      at: number
      /** Only in the page's main frame. */
      x?: number
      y?: number
      link?: string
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
    const send = (type, more) => {
      try {
        globalThis[${JSON.stringify(binding)}]?.(JSON.stringify({ type, at: Date.now(), ...more }))
      } catch {}
    }
    const isMain = window === top
    const input = (event) => {
      if (!event.isTrusted) return
      const link = event.type === 'click'
        ? event.composedPath().find((node) => node.href && node.matches?.('a, area'))?.href
        : undefined
      send(event.type, {
        ...(isMain && 'clientX' in event && { x: event.clientX, y: event.clientY }),
        ...(link !== undefined && { link: String(link) }),
      })
    }
    for (const type of ['pointerdown', 'pointerup', 'click', 'keydown', 'keyup']) {
      addEventListener(type, input, { capture: true, passive: true })
    }
    globalThis.navigation?.addEventListener('navigate', (event) => {
      if (event.hashChange || event.destination.sameDocument) return
      send('navigate', {
        url: event.destination.url,
        direct: event.userInitiated,
        save: event.downloadRequest !== null,
      })
    })
    send('ready', { used: navigator.userActivation?.hasBeenActive ?? true })
  })()`
}

/** Has pages tell what is done in them; one per browser connection. */
export class PageReports {
  private readonly bindings = new Set<string>()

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
      if (!this.bindings.has(name)) return
      onReport(
        JSON.parse(payload) as PageReport,
        sessionId,
        `${sessionId}:${executionContextId}`,
      )
    })
  }

  /**
   * Starts the reports of one page session, or of one frame with a session
   * of its own, now and for every later document. Returns how to end them.
   */
  async start(sessionId: SessionId): Promise<() => void> {
    const { Page, Runtime } = this.connection.session(sessionId)
    // A name of its own each time: the script of an earlier start may still
    // be in the page, and would report everything a second time.
    const binding = `__roo_${crypto.randomUUID().replaceAll('-', '')}`
    this.bindings.add(binding)
    await Promise.all([Page.enable(), Runtime.enable()])
    await Runtime.addBinding({ name: binding, executionContextName: WORLD })
    const { identifier } = await Page.addScriptToEvaluateOnNewDocument({
      source: reportScript(binding),
      worldName: WORLD,
      runImmediately: true,
    })
    return () => {
      this.bindings.delete(binding)
      // The page may be gone by now.
      Page.removeScriptToEvaluateOnNewDocument({ identifier }).catch(() => {})
      Runtime.removeBinding({ name: binding }).catch(() => {})
    }
  }
}
