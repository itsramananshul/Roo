import { TOOL_LIMITS } from '@roo/shared/constants/limits'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import { writeTempToolOutputFile } from './output-file'
import { searchPageLines } from './page-line-search'
import { wrapUntrusted } from './trust-boundary'

const DEFAULT_LIMIT = 50
const LINE_TRUNCATION_MARKER = '... [truncated]'
const INCOMPLETE_NOTE =
  'The search is incomplete: this pattern is too slow for some lines, so they were not checked and there may be more matches. Use a simpler pattern, without a repeat inside a repeat such as (\\w+\\s?)+.'
const REF_SUFFIX_PATTERN = / \[ref=e\d+\]$/

const PAGE_CONTENT_EXPRESSION = `(function() {
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, CANVAS: 1, VIDEO: 1, AUDIO: 1, OBJECT: 1, EMBED: 1, SVG: 1 };
  var BLOCK = { ADDRESS: 1, ARTICLE: 1, ASIDE: 1, BLOCKQUOTE: 1, DD: 1, DIV: 1, DL: 1, DT: 1, FIELDSET: 1, FIGCAPTION: 1, FIGURE: 1, FOOTER: 1, FORM: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, HEADER: 1, HR: 1, LI: 1, MAIN: 1, NAV: 1, OL: 1, P: 1, PRE: 1, SECTION: 1, TABLE: 1, TBODY: 1, TD: 1, TH: 1, THEAD: 1, TR: 1, UL: 1 };
  var parts = [];
  var unread = 0;
  function hidden(el) {
    if (el.hidden || (el.getAttribute && el.getAttribute('aria-hidden') === 'true')) return true;
    try {
      var s = getComputedStyle(el);
      return s && (s.display === 'none' || s.visibility === 'hidden');
    } catch (e) {
      return false;
    }
  }
  function walk(node) {
    if (!node) return;
    if (node.nodeType === 3) {
      parts.push(node.textContent || '');
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
    var tag = node.tagName ? String(node.tagName).toUpperCase() : '';
    if (tag && SKIP[tag]) return;
    if (node.nodeType === 1 && hidden(node)) return;
    if (tag === 'BR') {
      parts.push('\\n');
      return;
    }
    if (tag === 'IFRAME' || tag === 'FRAME') {
      var idoc = null;
      try { idoc = node.contentDocument; } catch (e) { idoc = null; }
      if (idoc && idoc.body) {
        walk(idoc.body);
        parts.push('\\n');
      } else if (node.getAttribute && (node.getAttribute('src') || node.getAttribute('srcdoc'))) {
        unread++;
      }
      return;
    }
    var block = BLOCK[tag] === 1;
    if (block) parts.push('\\n');
    if (node.shadowRoot) walk(node.shadowRoot);
    else if (node.childNodes) {
      for (var i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i]);
    }
    if (block) parts.push('\\n');
  }
  var root = document.body || document.documentElement;
  walk(root);
  var text = parts.join('')
    .replace(/[ \\t]+\\n/g, '\\n')
    .replace(/\\n[ \\t]+/g, '\\n')
    .replace(/\\n{3,}/g, '\\n\\n')
    .trim();
  return { text: text, unread: unread };
})()`

export const grep = defineTool({
  name: 'grep',
  description:
    'Search the page without dumping it. over="ax" greps the snapshot lines (matches keep their [ref=eN]); over="content" greps visible text. Returns matching lines.',
  input: z
    .object({
      page: z.number().int(),
      pattern: z.string().describe('Case-insensitive regular expression.'),
      over: z.enum(['ax', 'content']).default('ax'),
      limit: z.number().optional().describe('Max matching lines (default 50).'),
    })
    .strict(),
  annotations: { title: 'Search page', readOnlyHint: true },
  handler: async (args, ctx) => {
    let regex: RegExp
    try {
      regex = new RegExp(args.pattern, 'i')
    } catch (err) {
      return errorResult(
        `grep: invalid regex - ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    let haystack: string
    let unreadFrames = 0
    if (args.over === 'ax') {
      haystack = (await ctx.session.observe(args.page).snapshot()).text
    } else {
      const { session } = await ctx.session.pages.getSession(args.page)
      const result = await session.Runtime.evaluate({
        expression: PAGE_CONTENT_EXPRESSION,
        returnByValue: true,
      })
      const value = result.result?.value as
        | string
        | { text?: unknown; unread?: unknown }
        | undefined
      if (value && typeof value === 'object') {
        haystack = typeof value.text === 'string' ? value.text : ''
        unreadFrames =
          typeof value.unread === 'number' ? Math.max(0, value.unread) : 0
      } else {
        haystack = value ?? ''
      }
    }

    haystack = haystack.replace(/[\u00A0\u202F]/g, ' ')
    const limit = clampLimit(args.limit)
    const {
      matches,
      complete,
      total: matchedTotal,
    } = await searchPageLines(regex, haystack.split('\n'), limit, {
      signal: ctx.signal,
    })
    const incomplete = complete ? {} : { incomplete: true }
    const total = complete ? matchedTotal : undefined
    const cut = total !== undefined && total > matches.length
    const frameNote =
      unreadFrames > 0
        ? `Part of the page was not searched: ${unreadFrames} iframe(s) could not be read (cross-origin).`
        : undefined
    const note = [
      ...(complete ? [] : [INCOMPLETE_NOTE]),
      ...(cut
        ? [
            `Showing ${matches.length} of ${total} matching lines (limit ${limit}).`,
          ]
        : []),
      ...(frameNote ? [frameNote] : []),
    ]
    const frameField = {
      ...(unreadFrames > 0 && { unreadFrames }),
      ...(cut && { total, truncated: true }),
    }
    if (matches.length === 0) {
      return textResult(
        [
          complete ? 'no matches' : INCOMPLETE_NOTE,
          ...(frameNote ? [frameNote] : []),
        ].join('\n\n'),
        {
          page: args.page,
          over: args.over,
          count: 0,
          matches: [],
          ...incomplete,
          ...frameField,
        },
      )
    }

    const origin = ctx.session.pages.getInfo(args.page)?.url ?? 'unknown'
    const renderedMatches = matches.map(clampRenderedLine)
    const fullMatchesText = matches.join('\n')
    const renderedText = renderedMatches.join('\n')
    const lineTruncated = renderedMatches.some((line, index) => {
      return line !== matches[index]
    })
    const totalTruncated =
      renderedText.length > TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS
    const inlineText = clampText(
      renderedText,
      TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS,
    )

    if (lineTruncated || totalTruncated) {
      try {
        const path = await writeTempToolOutputFile({
          toolName: 'grep',
          extension: 'txt',
          content: wrapUntrusted(fullMatchesText, origin),
        })
        return textResult(
          [
            wrapUntrusted(inlineText, origin),
            `Grep output truncated for ${matches.length} match(es). Full matches (${fullMatchesText.length} chars) saved to: ${path}`,
            ...note,
          ].join('\n\n'),
          {
            page: args.page,
            over: args.over,
            count: matches.length,
            matches: renderedMatches,
            ...incomplete,
            ...frameField,
            contentLength: fullMatchesText.length,
            writtenToFile: true,
            path,
          },
        )
      } catch (error) {
        const saveError = error instanceof Error ? error.message : String(error)
        return textResult(
          [
            wrapUntrusted(inlineText, origin),
            `Grep output truncated for ${matches.length} match(es). Full matches (${fullMatchesText.length} chars) could not be saved to a Roo output file: ${saveError}`,
            ...note,
          ].join('\n\n'),
          {
            page: args.page,
            over: args.over,
            count: matches.length,
            matches: renderedMatches,
            ...incomplete,
            ...frameField,
            contentLength: fullMatchesText.length,
            writtenToFile: false,
            outputWriteFailed: true,
            error: saveError,
          },
        )
      }
    }

    return textResult(
      [wrapUntrusted(renderedText, origin), ...note].join('\n\n'),
      {
        page: args.page,
        over: args.over,
        count: matches.length,
        matches: renderedMatches,
        ...incomplete,
        ...frameField,
      },
    )
  },
})

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT
  const whole = Math.floor(limit)
  if (whole <= 0) return DEFAULT_LIMIT
  return Math.min(whole, TOOL_LIMITS.GREP_MAX_MATCHES)
}

function clampRenderedLine(line: string): string {
  const maxChars = TOOL_LIMITS.GREP_MATCH_LINE_MAX_CHARS
  const refSuffix = line.match(REF_SUFFIX_PATTERN)?.[0]
  if (
    refSuffix &&
    line.length > maxChars &&
    refSuffix.length + LINE_TRUNCATION_MARKER.length <= maxChars
  ) {
    const prefix = line.slice(0, -refSuffix.length)
    return `${clampText(prefix, maxChars - refSuffix.length)}${refSuffix}`
  }
  return clampText(line, maxChars)
}

function clampText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const prefixLength = Math.max(0, maxChars - LINE_TRUNCATION_MARKER.length)
  return `${text.slice(0, prefixLength)}${LINE_TRUNCATION_MARKER}`
}
