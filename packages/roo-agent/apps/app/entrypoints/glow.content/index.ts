import confetti from 'canvas-confetti'
import { renderMarkedFavicon } from '@/lib/browser/faviconIcon'
import { FaviconMarker } from '@/lib/browser/faviconMarker'
import { WorkingGlow } from '@/lib/browser/workingGlow'
import {
  RuntimeMessageType,
  sendRuntimeMessage,
} from '@/lib/messaging/runtime/runtimeMessages'
import type { GlowMessage } from './GlowMessage'

const GLOW_OVERLAY_ID = 'roo-glow-overlay'
const GLOW_STYLES_ID = 'roo-glow-styles'
const GLOW_STOP_BTN_ID = 'roo-glow-stop-btn'

const GLOW_THICKNESS = 1.0
const GLOW_OPACITY = 0.6
/** How often a lit page asks whether its tab is still being worked in. */
const LIT_RECHECK_MS = 25_000

let working: WorkingGlow | null = null
/**
 * An overlay made before the page had a <body>, waiting to be added. It is
 * not in the document yet, so the id lookups below cannot see it.
 */
let pendingOverlay: HTMLElement | null = null
let faviconMarker: FaviconMarker | null = null

/**
 * The blue dot on this tab's favicon. It follows the same working-tab
 * signal as the glow, but unlike the overlay it stays while the tab is in
 * the background: that is where the tab list needs it.
 */
function workingFavicon(): FaviconMarker {
  faviconMarker ??= new FaviconMarker({
    document,
    pageUrl: () => location.href,
    render: (source) => renderMarkedFavicon(source),
  })
  return faviconMarker
}

function injectStyles(): void {
  if (document.getElementById(GLOW_STYLES_ID)) {
    return
  }

  const t = GLOW_THICKNESS

  const style = document.createElement('style')
  style.id = GLOW_STYLES_ID
  style.textContent = `
    @keyframes roo-glow-pulse {
      0% {
        box-shadow:
          inset 0 0 ${58 * t}px ${26 * t}px transparent,
          inset 0 0 ${50 * t}px ${22 * t}px rgba(52, 102, 246, 0.06),
          inset 0 0 ${42 * t}px ${18 * t}px rgba(52, 102, 246, 0.12),
          inset 0 0 ${34 * t}px ${14 * t}px rgba(52, 102, 246, 0.18);
      }
      50% {
        box-shadow:
          inset 0 0 ${72 * t}px ${35 * t}px transparent,
          inset 0 0 ${64 * t}px ${32 * t}px rgba(52, 102, 246, 0.10),
          inset 0 0 ${54 * t}px ${26 * t}px rgba(52, 102, 246, 0.18),
          inset 0 0 ${46 * t}px ${22 * t}px rgba(52, 102, 246, 0.24);
      }
      100% {
        box-shadow:
          inset 0 0 ${58 * t}px ${26 * t}px transparent,
          inset 0 0 ${50 * t}px ${22 * t}px rgba(52, 102, 246, 0.06),
          inset 0 0 ${42 * t}px ${18 * t}px rgba(52, 102, 246, 0.12),
          inset 0 0 ${34 * t}px ${14 * t}px rgba(52, 102, 246, 0.18);
      }
    }

    @keyframes roo-glow-fade-in {
      from { opacity: 0; }
      to { opacity: ${GLOW_OPACITY}; }
    }

    @keyframes roo-glow-btn-fade-in {
      from { opacity: 0; }
      to { opacity: 1; }
    }

    #${GLOW_OVERLAY_ID} {
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      width: 100% !important;
      height: 100% !important;
      pointer-events: none !important;
      z-index: 2147483647 !important;
      opacity: 0;
      will-change: opacity;
      animation:
        roo-glow-pulse 3s ease-in-out infinite,
        roo-glow-fade-in 420ms cubic-bezier(0.22, 1, 0.36, 1) forwards !important;
    }

    #${GLOW_STOP_BTN_ID} {
      position: fixed !important;
      bottom: 24px !important;
      left: 50% !important;
      transform: translateX(-50%) !important;
      width: 48px !important;
      height: 48px !important;
      border-radius: 50% !important;
      background: rgba(220, 38, 38, 0.95) !important;
      color: white !important;
      border: none !important;
      pointer-events: auto !important;
      cursor: pointer !important;
      z-index: 2147483647 !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      line-height: 1 !important;
      padding: 0 !important;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3) !important;
      opacity: 0;
      animation: roo-glow-btn-fade-in 420ms cubic-bezier(0.22, 1, 0.36, 1) forwards !important;
    }

    #${GLOW_STOP_BTN_ID}:hover {
      background: rgba(185, 28, 28, 1) !important;
    }

    @media print {
      #${GLOW_OVERLAY_ID},
      #${GLOW_STOP_BTN_ID} {
        display: none !important;
      }
    }
  `
  const appendStyle = () => document.head.appendChild(style)

  if (document.head) {
    appendStyle()
  } else {
    document.addEventListener('DOMContentLoaded', appendStyle, { once: true })
  }
}

function startGlow(): void {
  // Idempotent: the page asks again when it is shown and the background
  // re-sends after a load, and a glowing page must not restart its fade-in.
  if (pendingOverlay || document.getElementById(GLOW_OVERLAY_ID)) return
  injectStyles()

  const overlay = document.createElement('div')
  overlay.id = GLOW_OVERLAY_ID
  // Roo's own controls are not part of the page. Without this the agent's
  // page snapshot listed the stop button as an unnamed page button, and a
  // model looking for "Submit" clicked it and stopped its own run.
  overlay.setAttribute('aria-hidden', 'true')

  const button = document.createElement('button')
  button.id = GLOW_STOP_BTN_ID
  button.title = 'Stop Roo'
  button.tabIndex = -1
  button.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="white" xmlns="http://www.w3.org/2000/svg"><rect x="1" y="1" width="14" height="14" rx="2"/></svg>'
  button.addEventListener('click', (event) => {
    // The button is in the page's own document: only the user may press it.
    if (!event.isTrusted) return
    const conversationId = working?.conversationId
    if (conversationId) {
      void sendRuntimeMessage(RuntimeMessageType.stopAgent, { conversationId })
    }
  })

  overlay.appendChild(button)

  if (document.body) {
    document.body.appendChild(overlay)
  } else {
    // A second start before the body exists must not add a second overlay,
    // and a stop meanwhile must keep this one out of the page.
    pendingOverlay = overlay
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        if (pendingOverlay !== overlay) return
        pendingOverlay = null
        document.body.appendChild(overlay)
      },
      { once: true },
    )
  }
}

function fireConfetti(): void {
  const colors = ['#fb6618', '#ff8a4c', '#fbbf24', '#34d399', '#60a5fa']
  const defaults = { colors, ticks: 200, gravity: 1.2, decay: 0.94 }

  confetti({
    ...defaults,
    particleCount: 80,
    spread: 70,
    origin: { x: 0.3, y: 0.6 },
    angle: 60,
  })
  confetti({
    ...defaults,
    particleCount: 80,
    spread: 70,
    origin: { x: 0.7, y: 0.6 },
    angle: 120,
  })

  setTimeout(() => {
    confetti({
      ...defaults,
      particleCount: 60,
      spread: 100,
      origin: { x: 0.5, y: 0.7 },
    })
  }, 150)

  setTimeout(() => {
    confetti({
      ...defaults,
      particleCount: 40,
      spread: 120,
      origin: { x: 0.4, y: 0.65 },
      angle: 75,
    })
    confetti({
      ...defaults,
      particleCount: 40,
      spread: 120,
      origin: { x: 0.6, y: 0.65 },
      angle: 105,
    })
  }, 350)
}

function stopGlow(): void {
  pendingOverlay = null
  const overlay = document.getElementById(GLOW_OVERLAY_ID)
  if (overlay) {
    overlay.remove()
  }
}

export default defineContentScript({
  matches: ['*://*/*'],
  runAt: 'document_start',
  main() {
    const glow = new WorkingGlow({
      pull: async () =>
        (await sendRuntimeMessage(RuntimeMessageType.getWorkingConversation))
          .conversationId,
      show: startGlow,
      hide: stopGlow,
      mark: () => {
        void workingFavicon()
          .mark()
          .catch(() => undefined)
      },
      unmark: () => faviconMarker?.unmark(),
      celebrate: fireConfetti,
    })
    working = glow

    browser.runtime.onMessage.addListener(
      (message: GlowMessage, _sender, sendResponse) => {
        if (
          typeof message !== 'object' ||
          !('conversationId' in message) ||
          !('isActive' in message)
        ) {
          return
        }

        glow.receive(message)
        sendResponse({ success: true })
        return true
      },
    )

    // Not `beforeunload`: it also fires for navigations that end up as a
    // download or are cancelled, which keep this page (and the run) going.
    // A page kept in the back/forward cache must not come back still marked
    // after the run ended; it asks again when it is shown.
    window.addEventListener('pagehide', () => glow.left())
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) void glow.sync()
    })

    document.addEventListener('visibilitychange', () => {
      // No overlay animating in a hidden page; it comes back with the page
      // while the agent is still working in this tab.
      if (document.hidden) glow.hidden()
      else void glow.sync()
    })

    // While lit, re-check now and then and when the window gains focus: a
    // lost "off" would otherwise leave the dot until the page goes away.
    const recheck = () => {
      if (glow.conversationId) void glow.sync()
    }
    window.addEventListener('focus', recheck)
    setInterval(recheck, LIT_RECHECK_MS)

    // The push that lit this tab may have gone to the page before this one
    // (a tab the agent opens is working before its first page commits).
    void glow.sync()
  },
})
