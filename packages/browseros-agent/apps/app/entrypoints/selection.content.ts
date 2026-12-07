import { TOOL_LIMITS } from '@browseros/shared/constants/limits'
import type { PageSnapshot } from '@browseros/shared/schemas/browser-context'
import {
  onRuntimeMessage,
  RuntimeMessageType,
  sendRuntimeMessage,
} from '@/lib/messaging/runtime/runtimeMessages'
import { selectedTextStorage } from '@/lib/selected-text/selectedTextStorage'

const MAX_SELECTED_TEXT_LENGTH = 5000

/** Keeps the heading outline short enough that it stays a summary, not a page. */
const MAX_HEADINGS = 40

const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim()

const metaContent = (selector: string): string | undefined => {
  const value = document
    .querySelector<HTMLMetaElement>(selector)
    ?.content?.trim()
  return value || undefined
}

/**
 * Reads what Comet-style page awareness needs from the page itself: visible
 * text, the heading outline and a few metadata fields. It runs at submit time,
 * so the read reflects the page as the user sees it now rather than a snapshot
 * taken when the tab opened, and the panel never needs chrome.scripting (the
 * built manifest only grants host access to the local server).
 */
function readPageSnapshot(): PageSnapshot {
  const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
    .map((heading) => ({
      level: Number(heading.tagName.slice(1)),
      text: oneLine(heading.textContent ?? ''),
    }))
    .filter((heading) => heading.text.length > 0)
    .slice(0, MAX_HEADINGS)

  const text = (document.body?.innerText ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS)

  return {
    url: window.location.href,
    title: document.title,
    description:
      metaContent('meta[name="description"]') ??
      metaContent('meta[property="og:description"]'),
    siteName: metaContent('meta[property="og:site_name"]'),
    headings,
    text,
  }
}

export default defineContentScript({
  matches: ['*://*/*'],
  runAt: 'document_idle',
  async main() {
    // Registered before the tab-id lookup: a page read needs no tab id, and
    // this is the only content script running on every site.
    onRuntimeMessage(RuntimeMessageType.getPageContext, () =>
      readPageSnapshot(),
    )

    const response = await sendRuntimeMessage(RuntimeMessageType.getTabId)
    const tabId: number | undefined = response?.tabId
    if (!tabId) return

    const key = String(tabId)

    document.addEventListener('mouseup', () => {
      const text = window.getSelection()?.toString().trim()

      if (text && text.length > 0) {
        selectedTextStorage.getValue().then((map) => {
          selectedTextStorage.setValue({
            ...map,
            [key]: {
              text: text.slice(0, MAX_SELECTED_TEXT_LENGTH),
              pageUrl: window.location.href,
              pageTitle: document.title,
              tabId,
              timestamp: Date.now(),
            },
          })
        })
      } else {
        selectedTextStorage.getValue().then((map) => {
          if (map[key]) {
            const { [key]: _, ...rest } = map
            selectedTextStorage.setValue(rest)
          }
        })
      }
    })
  },
})
