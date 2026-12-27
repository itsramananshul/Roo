import { TOOL_LIMITS } from '@roo/shared/constants/limits'
import type { PageSnapshot } from '@roo/shared/schemas/browser-context'
import {
  onRuntimeMessage,
  RuntimeMessageType,
  sendRuntimeMessage,
} from '@/lib/messaging/runtime/runtimeMessages'

/** Keeps the heading outline short enough that it stays a summary, not a page. */
const MAX_HEADINGS = 40

const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim()

/** Cuts text at maxChars without leaving half of an emoji behind. */
const fitText = (text: string, maxChars: number) => {
  const cut = text.length > maxChars ? text.slice(0, maxChars) : text
  return cut.replace(/[\uD800-\uDBFF]$/, '')
}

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

  const fullText = (document.body?.innerText ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const maxChars = TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS
  const textTruncated = fullText.length > maxChars
  const text = fitText(fullText, maxChars)

  return {
    url: window.location.href,
    title: document.title,
    description:
      metaContent('meta[name="description"]') ??
      metaContent('meta[property="og:description"]'),
    siteName: metaContent('meta[property="og:site_name"]'),
    headings,
    text,
    ...(textTruncated
      ? { textTruncated: true, textTotalLength: fullText.length }
      : {}),
  }
}

export default defineContentScript({
  matches: ['*://*/*'],
  runAt: 'document_idle',
  main() {
    let lastReported = ''
    // A new drag or double-click can select the same text again after the
    // panel dropped or sent the quote; a click on the page cannot.
    let selectedAgain = false
    // Text marked on the page before belongs to that page, not this one.
    const clearPreviousSelection = () => {
      lastReported = ''
      selectedAgain = false
      sendRuntimeMessage(RuntimeMessageType.selectedText, null).catch(
        () => undefined,
      )
    }
    clearPreviousSelection()
    window.addEventListener('pageshow', clearPreviousSelection)
    window.addEventListener('popstate', clearPreviousSelection)

    onRuntimeMessage(RuntimeMessageType.getPageContext, () =>
      readPageSnapshot(),
    )

    document.addEventListener('selectstart', (event) => {
      if (event.isTrusted) selectedAgain = true
    })

    // Only the user's own mouse counts. The page can dispatch made-up events,
    // and must not be able to attach its text to the user's next message.
    document.addEventListener('mouseup', (event) => {
      if (!event.isTrusted) return
      const pageUrl = window.location.href
      const pageTitle = document.title
      // A click that unmarks text clears the selection only after this event.
      setTimeout(() => {
        const text = window.getSelection()?.toString().trim() ?? ''
        const reselected = selectedAgain
        selectedAgain = false
        // A click elsewhere while the same text stays marked (or after the
        // panel dismissed it) must not attach it again.
        if (text === lastReported && !reselected) return
        lastReported = text
        const maxChars = TOOL_LIMITS.SELECTED_TEXT_MAX_CHARS
        const truncated = text ? text.length > maxChars : false

        // The background keeps it: pages cannot reach session storage. Fails
        // only when the extension was reloaded and this script is orphaned.
        sendRuntimeMessage(
          RuntimeMessageType.selectedText,
          text
            ? {
                text: fitText(text, maxChars),
                pageUrl,
                pageTitle,
                ...(truncated
                  ? { truncated: true, totalLength: text.length }
                  : {}),
              }
            : null,
        ).catch(() => undefined)
      }, 0)
    })
  },
})
