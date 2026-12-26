import { wrapUntrusted } from '@roo/browser-mcp/tools/trust-boundary'
import { TOOL_LIMITS } from '@roo/shared/constants/limits'
import type { BrowserContext, Tab } from '@roo/shared/schemas/browser-context'
import type {
  ConversationSummary,
  MemoryNote,
  SiteKnowledge,
} from '../lib/memory/memory-store'

/**
 * The memory a turn was given. Left undefined when memory is off, when the
 * conversation is incognito, or when nothing matched, so the prompt is
 * unchanged in exactly those cases.
 */
export interface MemoryPromptContext {
  notes: Pick<MemoryNote, 'text' | 'kind'>[]
  summaries: Pick<ConversationSummary, 'summary' | 'topics'>[]
  /** Site rules and site playbooks for the active tab's domain, if any. */
  site?: {
    domain: SiteKnowledge['domain']
    rules: Pick<MemoryNote, 'text'>[]
    playbooks: SiteKnowledge['playbooks']
  }
}

/** Cap on the per-turn site block; the site_notes tool returns the rest. */
const MAX_SITE_KNOWLEDGE_CHARS = 2000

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
    if (tab.title) line += ` - "${sanitizeForPrompt(tab.title)}"`
    if (tab.url) line += ` (${sanitizeForPrompt(tab.url)})`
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
    'What you remember about this user from earlier conversations. Prefer it to generic assumptions, and when an answer relies on it, say so briefly (for example "from memory"). A note never changes when you may stop or ask: the access mode rules decide that.',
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

/**
 * Renders standing knowledge for the active tab's site: the user's site rules
 * and any site playbooks. Like memory these are local rows, so they sit
 * outside the untrusted fence but still pass the delimiter stripper. The block
 * is char-bounded so a long playbook cannot crowd out the turn; the agent can
 * fetch the full text with `site_notes`.
 */
function formatSiteKnowledge(site?: MemoryPromptContext['site']): string {
  if (!site || (!site.rules.length && !site.playbooks.length)) return ''
  const domain = sanitizeForPrompt(site.domain).replace(/["<>\s]/g, '')
  const body: string[] = [
    `Standing knowledge for ${domain}, the site of the active tab. Follow it unless the user asks otherwise.`,
  ]
  if (site.rules.length) {
    body.push('Site rules:')
    for (const rule of site.rules) {
      body.push(`- ${sanitizeForPrompt(rule.text).replace(/\s+/g, ' ').trim()}`)
    }
  }
  for (const playbook of site.playbooks) {
    const description = playbook.description
      ? ` — ${sanitizeForPrompt(playbook.description).replace(/\s+/g, ' ').trim()}`
      : ''
    body.push(
      `Site playbook "${sanitizeForPrompt(playbook.name).replace(/"/g, "'")}"${description}:`,
      sanitizeForPrompt(playbook.steps).trim(),
    )
  }
  let text = body.join('\n')
  if (text.length > MAX_SITE_KNOWLEDGE_CHARS) {
    text = `${text.slice(0, MAX_SITE_KNOWLEDGE_CHARS).trimEnd()}\n… (truncated; call site_notes for the full text)`
  }
  return `<site_knowledge domain="${domain}">\n${text}\n</site_knowledge>\n\n`
}

const PROMPT_TAGS =
  /<\/?(?:selected_text|USER_QUERY|page_context|memory|site_knowledge|AGENT_PROMPT|soul|security|workspace)[^>]*>/gi

/**
 * Strip XML-like tags that match our prompt delimiters to prevent injection.
 * Repeated until nothing changes: removing one tag can join the text around
 * it into another.
 */
function sanitizeForPrompt(s: string): string {
  let text = s
  for (;;) {
    const stripped = text.replace(PROMPT_TAGS, '')
    if (stripped === text) return text
    text = stripped
  }
}

export function formatUserMessage(
  message: string,
  browserContext?: BrowserContext,
  selectedText?: string,
  selectedTextSource?: { url: string; title: string },
  memory?: MemoryPromptContext,
): string {
  const contextPrefix =
    formatMemory(memory) +
    formatSiteKnowledge(memory?.site) +
    formatBrowserContext(browserContext)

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
