import type { BrowserSession } from '@roo/browser-core/core/session'
import type { AXNode } from '@roo/browser-core/core/snapshot/ax-types'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { defineTool, textResult } from './framework'
import { listPageFrames, type PageFrame, type PageFrames } from './page-frames'
import { wrapUntrusted } from './trust-boundary'

/**
 * Deterministic page assertions: pass/fail with evidence, no model call.
 * `verifyPage` is the reusable core for playbooks and page watches; the
 * `verify` tool is a thin wrapper around it.
 */

const CHECK_TYPES = [
  'element_visible',
  'element_absent',
  'text_visible',
  'text_absent',
  'url',
  'title',
  'count',
  'value',
] as const

const MAX_CHECKS = 20
const MAX_ELEMENT_MATCHES = 50
const EVIDENCE_CHARS = 160

export const verifyCheckSchema = z
  .object({
    type: z.enum(CHECK_TYPES),
    role: z
      .string()
      .max(64)
      .optional()
      .describe('Accessibility role to match, e.g. "button", "heading".'),
    name: z
      .string()
      .max(500)
      .optional()
      .describe('Accessible name to match (substring unless exact=true).'),
    text: z
      .string()
      .max(2_000)
      .optional()
      .describe(
        'For text_visible/text_absent: text that must (not) be on the page. For element checks: matched against the accessible name like `name`.',
      ),
    selector: z
      .string()
      .max(1_000)
      .optional()
      .describe('CSS selector target instead of role/name.'),
    ref: z
      .string()
      .max(32)
      .optional()
      .describe('Ref from the last snapshot as the target.'),
    equals: z
      .string()
      .max(5_000)
      .optional()
      .describe('url/title/value must equal this (count: use count).'),
    contains: z.string().max(5_000).optional(),
    pattern: z
      .string()
      .max(1_000)
      .optional()
      .describe('Regular expression the url/title/value must match.'),
    exact: z
      .boolean()
      .optional()
      .describe(
        'Case-sensitive, whole-name matching. Default false (case-insensitive substring).',
      ),
    count: z.number().int().min(0).optional().describe('Exact count wanted.'),
    min: z.number().int().min(0).optional(),
    max: z.number().int().min(0).optional(),
    includeHidden: z
      .boolean()
      .optional()
      .describe('count: also count hidden matches (default visible only).'),
  })
  .strict()

export type VerifyCheck = z.infer<typeof verifyCheckSchema>

export interface VerifyCheckResult {
  index: number
  type: VerifyCheck['type']
  passed: boolean
  /** Human-readable reason, quoting page data (treat as untrusted). */
  evidence: string
  actual?: string | number
}

export interface VerifyReport {
  passed: boolean
  url?: string
  results: VerifyCheckResult[]
}

export const verify = defineTool({
  name: 'verify',
  description:
    "Check the page deterministically before saying a task is done: element_visible / element_absent (by role+name, text, CSS selector or ref), text_visible / text_absent, url and title (equals, contains or pattern), count (count, min, max), value (an input's value equals/contains/pattern). All checks must pass; each returns pass/fail with evidence. No model call, nothing on the page changes.",
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      checks: z
        .array(verifyCheckSchema)
        .min(1)
        .max(MAX_CHECKS)
        .describe('Assertions to run, in order.'),
    })
    .strict(),
  annotations: { title: 'Verify page', readOnlyHint: true },
  handler: async (args, ctx) => {
    const report = await verifyPage(ctx.session, args.page, args.checks)
    const passedCount = report.results.filter((r) => r.passed).length
    const lines = report.results.map(
      (r) =>
        `${r.passed ? 'PASS' : 'FAIL'} ${r.index + 1}. ${r.type}: ${r.evidence}`,
    )
    const origin =
      report.url ?? ctx.session.pages.getInfo(args.page)?.url ?? 'unknown'
    return textResult(
      [
        `${report.passed ? 'PASSED' : 'FAILED'} ${passedCount}/${report.results.length} checks`,
        wrapUntrusted(lines.join('\n'), origin),
      ].join('\n'),
      { page: args.page, ...report },
    )
  },
})

/** Runs every check against the page; a check that cannot be evaluated fails with the reason. */
export async function verifyPage(
  browser: BrowserSession,
  page: number,
  checks: readonly VerifyCheck[],
): Promise<VerifyReport> {
  const { session } = await browser.pages.getSession(page)
  const results: VerifyCheckResult[] = []
  let url: string | undefined
  const content = pageContent(browser, page, session)

  for (const [index, check] of checks.entries()) {
    try {
      const outcome = await runCheck(browser, page, session, check, content)
      results.push({ index, type: check.type, ...outcome })
      if (check.type === 'url' && typeof outcome.actual === 'string') {
        url = outcome.actual
      }
    } catch (error) {
      results.push({
        index,
        type: check.type,
        passed: false,
        evidence: `could not evaluate: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  url ??= await readPageString(session, 'location.href').catch(() => undefined)
  return {
    passed: results.every((result) => result.passed),
    ...(url !== undefined && { url }),
    results,
  }
}

type Outcome = Omit<VerifyCheckResult, 'index' | 'type'>

/** What the checks read, fetched once and only when a check needs it. */
interface PageContent {
  /** AX nodes of the main document, or of one embedded frame. */
  axNodes(frame?: PageFrame): Promise<AXNode[]>
  frames(): Promise<PageFrames>
}

function pageContent(
  browser: BrowserSession,
  page: number,
  session: ProtocolApi,
): PageContent {
  const trees = new Map<PageFrame | undefined, AXNode[]>()
  let frames: PageFrames | undefined
  return {
    async axNodes(frame) {
      let nodes = trees.get(frame)
      if (!nodes) {
        const tree = await (
          frame?.session ?? session
        ).Accessibility.getFullAXTree(frame?.axParams ?? {})
        nodes = (tree.nodes as AXNode[]).filter((node) => !node.ignored)
        trees.set(frame, nodes)
      }
      return nodes
    },
    async frames() {
      frames ??= await listPageFrames(
        browser,
        page,
        async (owner, backendNodeId) =>
          (await inspectNode(owner, backendNodeId)).visible,
      )
      return frames
    },
  }
}

async function runCheck(
  browser: BrowserSession,
  page: number,
  session: ProtocolApi,
  check: VerifyCheck,
  content: PageContent,
): Promise<Outcome> {
  switch (check.type) {
    case 'url':
    case 'title': {
      const actual = await readPageString(
        session,
        check.type === 'url' ? 'location.href' : 'document.title',
      )
      return compareString(actual, check)
    }
    case 'text_visible':
    case 'text_absent': {
      if (!check.text) return invalid('needs text')
      const body = await readPageString(
        session,
        "document.body ? document.body.innerText : ''",
      )
      const exact = check.exact ?? false
      let hit = findText(body, check.text, exact)
      let unread = 0
      if (hit === undefined) {
        const embedded = await findTextInFrames(content, check.text, exact)
        hit = embedded.hit
        unread = embedded.unread
      }
      const present = hit !== undefined
      const passed = check.type === 'text_visible' ? present : !present
      return {
        passed,
        evidence: present
          ? `found "${hit}"`
          : `"${clip(check.text)}" is not in the visible text${unreadNote(unread)}`,
      }
    }
    case 'element_visible':
    case 'element_absent':
    case 'count':
    case 'value': {
      const elements = await resolveElements(
        browser,
        page,
        session,
        check,
        content,
      )
      if ('error' in elements) return invalid(elements.error)
      const outcome = judgeElements(check, elements.matches)
      return {
        ...outcome,
        evidence: `${outcome.evidence}${unreadNote(elements.unread)}`,
      }
    }
  }
}

/** Looks for the text in every embedded frame the user can see. */
async function findTextInFrames(
  content: PageContent,
  text: string,
  exact: boolean,
): Promise<{ hit?: string; unread: number }> {
  const { frames, unread } = await content.frames()
  let failed = 0
  for (const frame of frames) {
    if (!frame.shown) continue
    try {
      const body = await callOnNode(
        frame.session,
        frame.documentNodeId,
        "function(){return this.body?this.body.innerText:''}",
      )
      const hit = findText(String(body ?? ''), text, exact)
      if (hit !== undefined) return { hit, unread }
    } catch {
      failed++
    }
  }
  return { unread: unread + failed }
}

/** Says that the evidence leaves something out. */
function unreadNote(unread: number): string {
  return unread > 0
    ? ` (${unread} embedded frame(s) on the page could not be read)`
    : ''
}

export interface ElementState {
  label: string
  visible: boolean
  value?: string
  displayValue?: string
  box?: { x: number; y: number; width: number; height: number }
}

/** Pure verdict for element checks over already-inspected matches. */
export function judgeElements(
  check: VerifyCheck,
  matches: readonly ElementState[],
): Outcome {
  const visible = matches.filter((match) => match.visible)
  const describe = (match: ElementState) =>
    `${match.label}${match.box ? ` at (${match.box.x},${match.box.y} ${match.box.width}x${match.box.height})` : ''}`
  switch (check.type) {
    case 'element_visible':
      return visible[0]
        ? { passed: true, evidence: `visible: ${describe(visible[0])}` }
        : {
            passed: false,
            evidence:
              matches.length > 0
                ? `${matches.length} match(es) but none visible, e.g. ${matches[0]?.label}`
                : 'no matching element',
          }
    case 'element_absent':
      return visible[0]
        ? { passed: false, evidence: `still visible: ${describe(visible[0])}` }
        : {
            passed: true,
            evidence:
              matches.length > 0
                ? `${matches.length} match(es), all hidden`
                : 'no matching element',
          }
    case 'count': {
      const counted = check.includeHidden ? matches : visible
      return compareCount(counted.length, check)
    }
    case 'value': {
      const target = matches[0]
      if (!target) return { passed: false, evidence: 'no matching element' }
      const actual = target.value ?? ''
      const byValue = compareString(actual, check)
      if (byValue.passed || target.displayValue === undefined) {
        return { ...byValue, evidence: `${target.label}: ${byValue.evidence}` }
      }
      const byDisplay = compareString(target.displayValue, check)
      return {
        ...byDisplay,
        evidence: `${target.label}: ${byDisplay.evidence}`,
      }
    }
    default:
      return invalid(`not an element check: ${check.type}`)
  }
}

/** equals / contains / pattern against a string; fails when none is given. */
export function compareString(
  actual: string,
  check: Pick<VerifyCheck, 'equals' | 'contains' | 'pattern' | 'exact'>,
): Outcome {
  const shown = `"${clip(actual)}"`
  const passing: string[] = []
  const problems: string[] = []
  if (check.equals !== undefined) {
    const passed = check.exact
      ? actual === check.equals
      : normalize(actual) === normalize(check.equals)
    const text = `${shown} ${passed ? '=' : '!='} "${clip(check.equals)}"`
    ;(passed ? passing : problems).push(text)
  }
  if (check.contains !== undefined) {
    const passed = check.exact
      ? actual.includes(check.contains)
      : normalize(actual).includes(normalize(check.contains))
    const text = `${shown} ${passed ? 'contains' : 'does not contain'} "${clip(check.contains)}"`
    ;(passed ? passing : problems).push(text)
  }
  if (check.pattern !== undefined) {
    let regex: RegExp
    try {
      regex = new RegExp(check.pattern, check.exact ? '' : 'i')
    } catch (error) {
      return invalid(
        `invalid pattern: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const passed = regex.test(actual)
    const text = `${shown} ${passed ? 'matches' : 'does not match'} /${check.pattern}/`
    ;(passed ? passing : problems).push(text)
  }
  if (passing.length === 0 && problems.length === 0) {
    return invalid('needs equals, contains or pattern')
  }
  return {
    passed: problems.length === 0,
    actual,
    evidence: (problems.length === 0 ? passing : problems).join('; '),
  }
}

/** count / min / max against a number; fails when none is given. */
export function compareCount(
  actual: number,
  check: Pick<VerifyCheck, 'count' | 'min' | 'max'>,
): Outcome {
  if (
    check.count === undefined &&
    check.min === undefined &&
    check.max === undefined
  ) {
    return invalid('needs count, min or max')
  }
  const problems: string[] = []
  if (check.count !== undefined && actual !== check.count) {
    problems.push(`expected ${check.count}`)
  }
  if (check.min !== undefined && actual < check.min) {
    problems.push(`expected at least ${check.min}`)
  }
  if (check.max !== undefined && actual > check.max) {
    problems.push(`expected at most ${check.max}`)
  }
  return {
    passed: problems.length === 0,
    actual,
    evidence:
      problems.length === 0
        ? `count ${actual}`
        : `count ${actual}, ${problems.join(', ')}`,
  }
}

/** Matches non-ignored AX nodes by role and/or name (substring, case-insensitive unless exact). */
export function matchAxNodes(
  nodes: readonly AXNode[],
  query: {
    role?: string
    name?: string
    exact?: boolean
    includeText?: boolean
  },
): AXNode[] {
  const role = query.role?.toLowerCase()
  return nodes.filter((node) => {
    if (node.ignored || node.backendDOMNodeId === undefined) return false
    const nodeRole = String(node.role?.value ?? '')
    if (nodeRole === 'InlineTextBox') return false
    if (role !== undefined && nodeRole.toLowerCase() !== role) return false
    // Plain text runs answer "is this text shown" but would double-count
    // controls whose name is the same text.
    if (nodeRole === 'StaticText' && role === undefined && !query.includeText) {
      return false
    }
    if (query.name === undefined) return role !== undefined
    const name = String(node.name?.value ?? '')
    return query.exact
      ? name === query.name
      : normalize(name).includes(normalize(query.name))
  })
}

const INSPECT_ELEMENT = `function(){
  var el=this.nodeType===1?this:this.parentElement;
  if(!el)return {visible:false};
  var r=el.getBoundingClientRect();
  var styleOk=typeof el.checkVisibility==='function'
    ?el.checkVisibility({opacityProperty:true,visibilityProperty:true})
    :getComputedStyle(el).visibility!=='hidden';
  var out={visible:styleOk&&r.width>0&&r.height>0,
    box:{x:Math.round(r.left),y:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)}};
  if('value' in el&&typeof el.value==='string')out.value=el.value;
  else if(el.isContentEditable)out.value=el.innerText;
  if(el.tagName==='SELECT'&&el.selectedOptions&&el.selectedOptions[0])out.displayValue=el.selectedOptions[0].text;
  return out;
}`

const INSPECT_SELECTOR = `function(sel,limit){
  var all=Array.prototype.slice.call(document.querySelectorAll(sel),0);
  if(limit>0)all=all.slice(0,limit);
  var inspect=${INSPECT_ELEMENT};
  return all.map(function(el){var o=inspect.call(el);
    o.label='<'+el.tagName.toLowerCase()+(el.id?'#'+el.id:'')+'> '+JSON.stringify(((el.innerText||el.value||el.getAttribute('aria-label')||'')+'').trim().slice(0,60));
    return o;});
}`

async function resolveElements(
  browser: BrowserSession,
  page: number,
  session: ProtocolApi,
  check: VerifyCheck,
  content: PageContent,
): Promise<{ matches: ElementState[]; unread: number } | { error: string }> {
  if (check.ref) {
    const resolved = await browser.observe(page).resolveRef(check.ref)
    const entry = browser.observe(page).lastRefs.get(check.ref)
    const state = await inspectNode(resolved.session, resolved.backendNodeId)
    return {
      matches: [
        {
          ...state,
          label: `${check.ref} ${entry?.role ?? ''} ${JSON.stringify(entry?.name ?? '')}`,
        },
      ],
      unread: 0,
    }
  }
  let matchesIn: (frame?: PageFrame) => Promise<ElementState[]>
  if (check.selector) {
    const args = [
      check.selector,
      check.type === 'count' ? 0 : MAX_ELEMENT_MATCHES,
    ]
    const result = await session.Runtime.evaluate({
      expression: `(${INSPECT_SELECTOR})(${args.map((arg) => JSON.stringify(arg)).join(', ')})`,
      returnByValue: true,
    })
    if (result.exceptionDetails) {
      return {
        error: `selector failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
      }
    }
    matchesIn = async (frame) => {
      const value = frame
        ? await callOnNode(
            frame.session,
            frame.documentNodeId,
            INSPECT_SELECTOR,
            args,
          )
        : result.result?.value
      return Array.isArray(value) ? (value as ElementState[]) : []
    }
  } else {
    const name = check.name ?? check.text
    if (check.role === undefined && name === undefined) {
      return { error: 'needs role, name, text, selector or ref' }
    }
    matchesIn = async (frame) => {
      const matched = matchAxNodes(await content.axNodes(frame), {
        role: check.role,
        name,
        exact: check.exact,
        includeText:
          check.type === 'element_visible' || check.type === 'element_absent',
      })
      const nodes =
        check.type === 'count' ? matched : matched.slice(0, MAX_ELEMENT_MATCHES)
      return inspectAxNodes(frame?.session ?? session, nodes)
    }
  }

  const matches = await matchesIn()
  // A match in the main document settles every check that needs only one.
  const settled =
    check.type === 'value'
      ? matches.length > 0
      : check.type !== 'count' && matches.some((match) => match.visible)
  if (settled) return { matches, unread: 0 }
  const { frames, unread } = await content.frames()
  let failed = 0
  for (const frame of frames) {
    try {
      const inFrame = await matchesIn(frame)
      matches.push(...inFrame.map((match) => frameMatch(match, frame)))
    } catch {
      if (frame.shown) failed++
    }
  }
  return { matches, unread: unread + failed }
}

/** A match inside a frame: its box is left out, as it counts from the frame's corner. */
function frameMatch(
  { box: _, ...match }: ElementState,
  frame: PageFrame,
): ElementState {
  return {
    ...match,
    visible: match.visible && frame.shown,
    label: `${match.label} in an embedded frame`,
  }
}

async function inspectAxNodes(
  session: ProtocolApi,
  nodes: readonly AXNode[],
): Promise<ElementState[]> {
  const states: ElementState[] = []
  for (let start = 0; start < nodes.length; start += MAX_ELEMENT_MATCHES) {
    const batch = nodes.slice(start, start + MAX_ELEMENT_MATCHES)
    states.push(
      ...(await Promise.all(
        batch.map(async (node) => ({
          ...(await inspectNode(session, node.backendDOMNodeId as number).catch(
            () => ({ visible: false }),
          )),
          label: `${String(node.role?.value ?? '')} ${JSON.stringify(String(node.name?.value ?? ''))}`,
        })),
      )),
    )
  }
  return states
}

async function inspectNode(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<Omit<ElementState, 'label'>> {
  const state = await callOnNode(session, backendNodeId, INSPECT_ELEMENT)
  return (state as Omit<ElementState, 'label'>) ?? { visible: false }
}

/** Runs a function with the node as `this`, in the document the node is in. */
async function callOnNode(
  session: ProtocolApi,
  backendNodeId: number,
  functionDeclaration: string,
  args: readonly unknown[] = [],
): Promise<unknown> {
  const resolved = await session.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  if (!objectId) return undefined
  try {
    const result = await session.Runtime.callFunctionOn({
      functionDeclaration,
      objectId,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text)
    return result.result?.value
  } finally {
    await session.Runtime.releaseObject({ objectId }).catch(() => {})
  }
}

async function readPageString(
  session: ProtocolApi,
  expression: string,
): Promise<string> {
  const result = await session.Runtime.evaluate({
    expression,
    returnByValue: true,
  })
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text,
    )
  }
  return String(result.result?.value ?? '')
}

/** Finds `needle` in `haystack`; returns a short excerpt around the hit. */
export function findText(
  haystack: string,
  needle: string,
  exact: boolean,
): string | undefined {
  const source = exact ? haystack : haystack.replace(/\s+/g, ' ')
  const target = exact ? needle : needle.replace(/\s+/g, ' ').trim()
  const at = exact
    ? source.indexOf(target)
    : source.toLowerCase().indexOf(target.toLowerCase())
  if (at < 0 || target === '') return undefined
  const pad = Math.max(0, Math.floor((EVIDENCE_CHARS - target.length) / 2))
  const start = Math.max(0, at - pad)
  const end = Math.min(source.length, at + target.length + pad)
  return `${start > 0 ? '…' : ''}${source.slice(start, end)}${end < source.length ? '…' : ''}`
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

function clip(text: string): string {
  return text.length > EVIDENCE_CHARS
    ? `${text.slice(0, EVIDENCE_CHARS - 1)}…`
    : text
}

function invalid(reason: string): Outcome {
  return { passed: false, evidence: `invalid check: ${reason}` }
}
