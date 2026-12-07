import { wrapUntrusted } from '@browseros/browser-mcp/tools/trust-boundary'
import { TOOL_LIMITS } from '@browseros/shared/constants/limits'
import type {
  BrowserContext,
  Tab,
} from '@browseros/shared/schemas/browser-context'
import type {
  ConversationSummary,
  MemoryNote,
} from '../lib/memory/memory-store'

/**
 * The memory a turn was given. Left undefined when memory is off, when the
 * conversation is incognito, or when nothing matched, so the prompt is
 * unchanged in exactly those cases.
 */
export interface MemoryPromptContext {
  notes: Pick<MemoryNote, 'text' | 'kind'>[]
  summaries: Pick<ConversationSummary, 'summary' | 'topics'>[]
}

/** Matches the panel's own cap so a hostile client cannot grow the prompt. */
const MAX_HEADINGS = 40

function formatBrowserContext(browserContext?: BrowserContext): string {
  if (!browserContext?.activeTab && !browserContext?.selectedTabs?.length) {
    return ''
  }

  const formatTab = (tab: {
    id: number
    url?: string
    title?: string
    pageId?: number
  }) => {
    let line = `Tab ${tab.id}`
    if (tab.pageId !== undefined) line += ` (Page ID: ${tab.pageId})`
    if (tab.title) line += ` - "${tab.title}"`
    if (tab.url) line += ` (${tab.url})`
    return line
  }

  const lines: string[] = ['## Browser Context']

  if (browserContext.windowId !== undefined) {
    lines.push(`**Window ID:** ${browserContext.windowId}`)
  }

  if (browserContext.activeTab) {
    lines.push(`**Active Tab:** ${formatTab(browserContext.activeTab)}`)
  }

  if (browserContext.selectedTabs?.length) {
    lines.push(`**Selected Tabs (${browserContext.selectedTabs.length}):**`)
    browserContext.selectedTabs.forEach((tab, i) => {
      lines.push(`  ${i + 1}. ${formatTab(tab)}`)
    })
  }

  const pageBlocks: string[] = []
  const renderedTabIds = new Set<number>()
  for (const tab of [
    browserContext.activeTab,
    ...(browserContext.selectedTabs ?? []),
  ]) {
    if (!tab?.page || renderedTabIds.has(tab.id)) continue
    renderedTabIds.add(tab.id)
    pageBlocks.push(formatPageContent(tab))
  }
  if (pageBlocks.length) lines.push('', ...pageBlocks)

  return `${lines.join('\n')}\n\n---\n\n`
}

/**
 * Renders what the panel read from a tab at submit time. The panel sends page
 * text on every message, so it is fenced exactly like tool-derived page content
 * and the model never has to ask for a snapshot just to read the page it was
 * opened on.
 */
function formatPageContent(tab: Tab): string {
  const page = tab.page
  if (!page) return ''

  const headingLines = page.headings
    .slice(0, MAX_HEADINGS)
    .map(
      (heading) =>
        `${'#'.repeat(Math.min(Math.max(heading.level, 1), 3))} ${sanitizeForPrompt(heading.text)}`,
    )

  const content = [
    `URL: ${sanitizeForPrompt(page.url)}`,
    `Title: ${sanitizeForPrompt(page.title)}`,
    page.description
      ? `Description: ${sanitizeForPrompt(page.description)}`
      : '',
    page.siteName ? `Site: ${sanitizeForPrompt(page.siteName)}` : '',
    ...(headingLines.length ? ['Headings:', ...headingLines] : []),
    'Visible text:',
    sanitizeForPrompt(page.text).slice(
      0,
      TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS,
    ),
  ]
    .filter(Boolean)
    .join('\n')

  return `**Page content for Tab ${tab.id}:**\n${wrapUntrusted(content, sanitizeForPrompt(page.url))}`
}

/**
 * Renders what memory contributed to this turn. Notes are local, user-editable
 * rows rather than page content, so they sit outside the untrusted fence, but
 * their text still passes through the delimiter stripper: a note can contain
 * whatever the model extracted, and it must not be able to forge prompt tags.
 */
function formatMemory(memory?: MemoryPromptContext): string {
  if (!memory?.notes.length && !memory?.summaries.length) return ''

  const lines = [
    '<memory>',
    'What you remember about this user from earlier conversations. Prefer it to generic assumptions, and when an answer relies on it, say so briefly (for example "from memory").',
  ]

  if (memory.notes.length) {
    lines.push('Notes:')
    for (const note of memory.notes) {
      lines.push(
        `- (${note.kind}) ${sanitizeForPrompt(note.text).replace(/\s+/g, ' ').trim()}`,
      )
    }
  }

  if (memory.summaries.length) {
    lines.push('Earlier conversations:')
    for (const summary of memory.summaries) {
      const topics = summary.topics.length
        ? ` [${summary.topics.map((topic) => sanitizeForPrompt(topic)).join(', ')}]`
        : ''
      lines.push(
        `- ${sanitizeForPrompt(summary.summary).replace(/\s+/g, ' ').trim()}${topics}`,
      )
    }
  }

  lines.push('</memory>')
  return `${lines.join('\n')}\n\n`
}

/** Strip XML-like tags that match our prompt delimiters to prevent injection. */
function sanitizeForPrompt(s: string): string {
  return s.replace(
    /<\/?(?:selected_text|USER_QUERY|page_context|memory|AGENT_PROMPT|soul|security|workspace)[^>]*>/gi,
    '',
  )
}

export function formatUserMessage(
  message: string,
  browserContext?: BrowserContext,
  selectedText?: string,
  selectedTextSource?: { url: string; title: string },
  memory?: MemoryPromptContext,
): string {
  const contextPrefix =
    formatMemory(memory) + formatBrowserContext(browserContext)

  let selectedTextBlock = ''
  if (selectedText) {
    const sanitizedText = sanitizeForPrompt(selectedText)
    const title = selectedTextSource?.title
      ? sanitizeForPrompt(selectedTextSource.title).replace(/"/g, "'")
      : ''
    const url = selectedTextSource?.url
      ? sanitizeForPrompt(selectedTextSource.url)
      : ''
    const source = title ? ` (from "${title}"${url ? ` — ${url}` : ''})` : ''
    selectedTextBlock = `<selected_text${source}>\n${sanitizedText}\n</selected_text>\n\n`
  }

  return `${contextPrefix}${selectedTextBlock}<USER_QUERY>\n${message}\n</USER_QUERY>`
}
