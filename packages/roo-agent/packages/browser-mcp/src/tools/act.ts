import { getClickPoint } from '@roo/browser-core/core/input/geometry'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { z } from 'zod/v4'
import {
  captureLocator,
  FOCUSED_LOCATOR,
  type LocatorBundle,
  refIdentity,
} from '../action-cache/locator'
import type { ToolResponse } from '../response'
import { type ActUiOutcome, runWithBrowserUi } from './act-browser-ui'
import { probeCommitTarget, runLedgeredCall } from './act-commit-guard'
import { fieldReadback } from './act-field-readback'
import { takeActTurn } from './act-queue'
import type { DiffDetail } from './diff-format'
import {
  defineTool,
  errorResult,
  type ToolContext,
  type ToolResult,
  textResult,
} from './framework'
import {
  latestMarks,
  type PageMark,
  type PageMarks,
  pageMarksKey,
  pageScroll,
} from './marks-store'
import { pageUiOf } from './page-ui-notes'
import { type SelectOutcome, selectInControl } from './select-widget'

/** The act `diff` arg: how much of the change to report back. */
type DiffArg = 'none' | 'summary' | 'full' | number

type InputApi = ReturnType<BrowserSession['input']>

/** What a kind may need beyond the input layer (select reads the page). */
interface ActEnv {
  session: BrowserSession
  page: number
  /** The call's stop signal: typing ends with the call instead of running on unseen. */
  signal?: AbortSignal
  /** Lines for the result: what the control shows now, or what did not get done. */
  notes: string[]
  /** Typed text or a key goes to the element behind `ref`. */
  keysAtRef?: boolean
  /** The click went to a disabled control and the page never heard of it. */
  unheard?: boolean
}

// Flat (not discriminated-union) schema: some providers reject nested anyOf JSON Schema. The kind
// is validated at runtime in the handler. All page mutation goes through this one tool.
export const act = defineTool({
  name: 'act',
  description:
    'Act on the page using refs from the last snapshot. kinds: click, type (inserts at the caret of the focused element, or of ref when given), fill (replaces the whole content of an input, textarea or rich-text/contenteditable editor; one field via ref+value, or many via fields[]), press (a key/combo, sent to the focused element, or to ref when given), hover, focus, check, uncheck, select (an option label or value; works on native selects and custom comboboxes/listboxes, and refuses with a code: option_not_found lists the options, ambiguous, not_editable, malformed_value), scroll, drag. Prefer the ref-based kinds; use the coordinate kinds (click_at/type_at/hover_at/drag_at) only when the target is not in the snapshot. Reads back a diff of what changed (control its size with the diff param) - re-snapshot if you need fresh refs. After fill/type/type_at/press the result quotes the resulting text of the field: check it against what you meant to enter, and if it is wrong (duplicated, in the wrong place, cut short) fill the whole intended text again rather than typing more. To change text already in a field, fill it with the complete new text. If a click or fill fails, scroll the target into view and retry once. To act on a numbered box from the latest screenshot_marks of this page, pass mark=N instead of ref (or instead of x/y for the *_at kinds; targetMark for the drag target). Never type credentials into a page you navigated to yourself; only into pages the user already opened or explicitly directed you to. Commit actions (place order, pay, send, post, submit, book, delete...) are written down: a repeat of one this task already started is refused until you check on the site whether it went through; if it did not, call again with repeat=true.',
  input: z
    .object({
      page: z.number().int(),
      kind: z.enum([
        'click',
        'click_at',
        'type',
        'type_at',
        'fill',
        'press',
        'hover',
        'hover_at',
        'focus',
        'check',
        'uncheck',
        'select',
        'scroll',
        'drag',
        'drag_at',
      ]),
      ref: z.string().optional().describe('Target element ref, e.g. "e12".'),
      mark: z
        .number()
        .int()
        .optional()
        .describe(
          'Mark number from the latest screenshot_marks of this page; replaces ref (or x/y for *_at kinds, startX/startY for drag_at).',
        ),
      targetMark: z
        .number()
        .int()
        .optional()
        .describe(
          'Drag target mark for kind=drag (replaces targetRef) or drag_at (replaces endX/endY).',
        ),
      text: z.string().optional().describe('Text for kind=type.'),
      value: z.string().optional().describe('Value for kind=fill/select.'),
      fields: z
        .array(z.object({ ref: z.string(), value: z.string() }).strict())
        .optional()
        .describe('Multiple fields for kind=fill, filled in order.'),
      key: z
        .string()
        .optional()
        .describe('Key/combo for kind=press, e.g. "Enter", "Control+a".'),
      direction: z.enum(['up', 'down', 'left', 'right']).optional(),
      amount: z
        .number()
        .optional()
        .describe('Scroll amount (wheel notches), default 3.'),
      x: z
        .number()
        .optional()
        .describe('Viewport x coordinate for *_at kinds.'),
      y: z
        .number()
        .optional()
        .describe('Viewport y coordinate for *_at kinds.'),
      targetRef: z.string().optional().describe('Target ref for kind=drag.'),
      startX: z.number().optional().describe('Drag start x coordinate.'),
      startY: z.number().optional().describe('Drag start y coordinate.'),
      endX: z.number().optional().describe('Drag end x coordinate.'),
      endY: z.number().optional().describe('Drag end y coordinate.'),
      button: z.enum(['left', 'middle', 'right']).optional(),
      clickCount: z.number().int().optional(),
      clear: z
        .boolean()
        .optional()
        .describe(
          'kind=fill replaces the content unless clear=false (then it types at the click point); kind=type_at clears first only with clear=true.',
        ),
      repeat: z
        .boolean()
        .optional()
        .describe(
          'Run a commit action (order, pay, send, post, delete...) that this task already started, once, after checking on the site that it did not go through.',
        ),
      diff: z
        .union([z.enum(['none', 'summary', 'full']), z.number()])
        .optional()
        .describe(
          'Post-action diff detail. "full" (default) returns the whole change diff; "summary" returns only change counts; "none" skips it; a number caps the inline diff to that many characters (overflow spilled to a local file). Use "none"/"summary"/a small number on large pages where a full diff floods context.',
        ),
    })
    .strict(),
  annotations: {
    title: 'Interact with page',
    destructiveHint: true,
  },
  handler: async (input, ctx, response) => {
    // Some models send every optional parameter: an empty list names no field.
    const args = input.fields?.length ? input : { ...input, fields: undefined }
    // Acts sent together on one page take turns; see act-queue.ts. Marks are
    // looked up in turn too: the act before may have left the page they are of.
    return takeActTurn(
      pageMarksKey(ctx.session, args.page),
      ctx.signal,
      async () => {
        const resolved = await resolveMarks(
          args,
          args.mark === undefined && args.targetMark === undefined
            ? undefined
            : await marksLookup(ctx.session, args.page),
        )
        if ('content' in resolved) return resolved
        return actOnPage(args, resolved, ctx, response)
      },
    )
  },
})

/** Performs one act and describes what it did. */
async function actOnPage(
  args: ActArgs & { page: number; diff?: DiffArg },
  resolved: ActArgs,
  ctx: ToolContext,
  response: ToolResponse,
): Promise<ToolResult> {
  const input = ctx.session.input(args.page)
  const env: ActEnv = {
    session: ctx.session,
    page: args.page,
    signal: ctx.signal,
    notes: [],
  }
  // Before the commit check below, which reads what the keys would submit
  // from the element that has focus.
  const refused = await aimKeys(resolved, input, env)
  if (refused) return refused
  // With a ledger (the server passes one), a click or key press that would
  // commit something (order, pay, send...) is written down first and a
  // repeat of one is refused; see act-commit-guard.ts and action-ledger.ts.
  const commit = ctx.actionLedger
    ? await probeCommitTarget(ctx.session, args.page, resolved)
    : undefined
  // Read the target's locator before acting: a click may navigate away.
  const locators = ctx.captureLocators
    ? await captureActLocators(ctx.session, args.page, resolved, env)
    : undefined

  // Dialogs, file choosers, popups and downloads the action opens are
  // browser UI the diff cannot show; see act-browser-ui.ts.
  const perform = (lastLook?: () => Promise<void>) =>
    runWithBrowserUi(ctx.session, args.page, args.kind, async () => {
      await lastLook?.()
      return runKind(resolved, input, env)
    })
  let outcome: ActUiOutcome<ToolResult | undefined>
  let ledgerNotice: string | undefined
  if (commit && ctx.actionLedger) {
    const ledgered = await runLedgeredCall(
      ctx,
      ctx.actionLedger,
      args.page,
      commit,
      { kind: args.kind, repeat: args.repeat },
      async (lastLook) => {
        const value = await perform(lastLook)
        return { value, ran: dispatchedBy(value, env) }
      },
    )
    if ('refused' in ledgered) return ledgered.refused
    outcome = ledgered.value
    ledgerNotice = ledgered.notice
  } else {
    outcome = await perform()
  }
  if (outcome.status === 'blocked') {
    return errorResult(`act ${args.kind} was not run. ${outcome.note}`)
  }
  if (outcome.status === 'done' && outcome.value) return outcome.value

  response.data({
    kind: args.kind,
    ...outcome.data,
    ...(locators && { locators }),
  })
  // A pending dialog freezes the page, so only a finished act reads its field back.
  const readback =
    outcome.status === 'done' ? await fieldReadback(resolved, input) : []
  const allNotes = [
    ...env.notes,
    ...outcome.notes,
    ...readback,
    ...(ledgerNotice ? [ledgerNotice] : []),
  ]
  const notes = allNotes.length ? `\n${allNotes.join('\n')}` : ''
  // A pending dialog freezes the page, so a diff readback would only hang.
  const detail = resolveDiffDetail(args.diff)
  if (detail !== 'none' && outcome.status === 'done') {
    response.includeDiff(args.page, { includeStructured: true, detail })
  }
  return textResult(`ok (${args.kind})${notes}`)
}

/**
 * Gives the element behind `ref` the keyboard before text or a key is sent to
 * it. Its own step, so that a dialog already open, or one the page opens when
 * the focus moves, stops the call before any key is sent.
 */
async function aimKeys(
  args: ActArgs,
  input: InputApi,
  env: ActEnv,
): Promise<ToolResult | undefined> {
  const { kind, ref } = args
  if (!ref || (kind !== 'type' && kind !== 'press')) return undefined
  const outcome = await runWithBrowserUi(env.session, env.page, 'focus', () =>
    input.focusForKeys(ref),
  )
  if (outcome.status === 'blocked') {
    return errorResult(`act ${kind} was not run. ${outcome.note}`)
  }
  if (outcome.status === 'dialog') {
    return errorResult(
      `act ${kind}: moving the keyboard to ${ref} opened a dialog, so nothing was sent. ${outcome.notes.join(' ')}`,
    )
  }
  env.keysAtRef = outcome.value === 'element'
  if (outcome.value === 'active') {
    env.notes.push(
      `${ref} cannot take the keyboard itself, so this went to the element that has focus.`,
    )
  }
  return undefined
}

/**
 * Whether an act outcome dispatched its input, for the action ledger: a
 * blocked act, a kind that refused its arguments or a click on a disabled
 * control never did; one that opened a dialog did, but whether it committed
 * hangs on the dialog's answer.
 */
function dispatchedBy(
  outcome: ActUiOutcome<ToolResult | undefined>,
  env: ActEnv,
): boolean | 'unconfirmed' {
  if (outcome.status === 'blocked' || env.unheard) return false
  if (outcome.status === 'dialog') return 'unconfirmed'
  return !outcome.value?.isError
}

/**
 * Locator bundles for the elements an act call targets (one ref, or each
 * field of a multi-fill), keyed by ref. Best effort: a target that cannot be
 * described is left out and the server records nothing for it. Text and keys
 * also report the element that gets them, as FOCUSED_LOCATOR.
 */
async function captureActLocators(
  session: BrowserSession,
  page: number,
  args: ActArgs,
  env: ActEnv,
): Promise<Record<string, LocatorBundle> | undefined> {
  const sendsKeys = args.kind === 'type' || args.kind === 'press'
  const refs =
    args.fields?.map((field) => field.ref) ??
    (args.ref && (!sendsKeys || env.keysAtRef) ? [args.ref] : [])
  if (!REF_KINDS.has(args.kind) && !sendsKeys) return undefined
  if (refs.length === 0 && !sendsKeys) return undefined
  const observer = session.observe(page)
  const url = session.pages.getInfo(page)?.url
  const out: Record<string, LocatorBundle> = {}
  for (const ref of refs) {
    const entry = observer.lastRefs.get(ref)
    try {
      const target = await observer.resolveRef(ref)
      out[ref] = await captureLocator(
        target.session,
        target.backendNodeId,
        url,
        entry && refIdentity(entry),
      )
    } catch {
      // Recording is an optimisation; the action itself still runs.
    }
  }
  if (sendsKeys) {
    try {
      const node = await session.input(page).focusedNode()
      if (node) {
        out[FOCUSED_LOCATOR] = await captureLocator(
          node.session,
          node.backendNodeId,
          url,
        )
      }
    } catch {
      // Left out: the server then does not store the text.
    }
  }
  return Object.keys(out).length ? out : undefined
}

/** Maps the act `diff` arg to a diff detail, or 'none' to skip the readback entirely (#2700). */
function resolveDiffDetail(diff: DiffArg | undefined): DiffDetail | 'none' {
  if (diff === undefined || diff === 'full') return 'full'
  if (diff === 'none' || diff === 'summary') return diff
  return { maxChars: Math.max(0, Math.floor(diff)) }
}

type ActArgs = {
  kind: string
  page?: number
  ref?: string
  mark?: number
  targetMark?: number
  text?: string
  value?: string
  fields?: { ref: string; value: string }[]
  key?: string
  direction?: 'up' | 'down' | 'left' | 'right'
  amount?: number
  x?: number
  y?: number
  targetRef?: string
  startX?: number
  startY?: number
  endX?: number
  endY?: number
  button?: 'left' | 'middle' | 'right'
  clickCount?: number
  clear?: boolean
  repeat?: boolean
}

const REF_KINDS = new Set([
  'click',
  'hover',
  'focus',
  'check',
  'uncheck',
  'select',
  'fill',
  'scroll',
  'drag',
])
const POINT_KINDS = new Set(['click_at', 'hover_at', 'type_at'])

interface MarksLookup {
  marks: PageMarks | undefined
  currentUrl?: string
  currentDocumentId?: string
  currentScroll?: { x: number; y: number }
  pointOf?: (ref: string) => Promise<{ x: number; y: number } | null>
}

/** The page's latest marks and the document it shows now, to tell stale ones. */
async function marksLookup(
  session: BrowserSession,
  page: number,
): Promise<MarksLookup> {
  const marks = latestMarks(pageMarksKey(session, page))
  // A dialog freezes the page, and act refuses to run behind it anyway.
  if (!marks || pageUiOf(session)?.pendingDialog(page)) return { marks }
  const observer = session.observe(page)
  const [now, currentScroll] = await Promise.all([
    observer.currentDocument(),
    pageScroll(session, page),
  ])
  return {
    marks,
    currentUrl: now.url,
    currentDocumentId: now.documentId,
    ...(currentScroll && { currentScroll }),
    pointOf: async (ref) => {
      try {
        const target = await observer.resolveRef(ref)
        const point = await getClickPoint(target.session, target.backendNodeId)
        const entry = observer.lastRefs?.get(ref)
        if (!entry?.frameId || !entry.frameSession) return point
        // A frame with its own process reports viewport coordinates in that
        // frame; click_at and hover_at dispatch them on the page session.
        const { session: pageSession } = await session.pages.getSession(page)
        const owner = await pageSession.DOM.getFrameOwner({
          frameId: entry.frameId,
        })
        const objectId = (
          await pageSession.DOM.resolveNode({
            backendNodeId: owner.backendNodeId,
          })
        ).object?.objectId
        if (!objectId) return null
        const offset = await pageSession.Runtime.callFunctionOn({
          objectId,
          functionDeclaration: `function(){
            var r=this.getBoundingClientRect(), s=getComputedStyle(this);
            var sx=this.offsetWidth?r.width/this.offsetWidth:1;
            var sy=this.offsetHeight?r.height/this.offsetHeight:1;
            return {
              x:r.left+(this.clientLeft+(parseFloat(s.paddingLeft)||0))*sx,
              y:r.top+(this.clientTop+(parseFloat(s.paddingTop)||0))*sy,
              sx:sx,
              sy:sy
            };
          }`,
          returnByValue: true,
        })
        const value = offset.result?.value as
          | { x: number; y: number; sx: number; sy: number }
          | undefined
        if (!value) return null
        return {
          x: value.x + point.x * value.sx,
          y: value.y + point.y * value.sy,
        }
      } catch {
        return null
      }
    },
  }
}

/**
 * Rewrites `mark`/`targetMark` into the ref or coordinates the kind already
 * understands, so every existing act shape keeps one code path. Marks come
 * from the latest screenshot_marks of the page; a navigation since then makes
 * them stale, and a stale mark must fail loudly rather than click whatever now
 * sits at the old coordinates.
 */
export async function resolveMarks(
  args: ActArgs,
  lookup: MarksLookup | undefined,
): Promise<ActArgs | ToolResult> {
  if (!lookup) return args
  const marks = lookup.marks
  if (!marks) {
    return errorResult(
      `act: no screenshot_marks for page ${args.page ?? ''} yet. Call screenshot_marks first, then pass mark=N.`,
    )
  }
  if (
    differ(marks.url, lookup.currentUrl) ||
    differ(marks.documentId, lookup.currentDocumentId)
  ) {
    return errorResult(
      'act: the page navigated since the last screenshot_marks, so its marks are stale. Call screenshot_marks again.',
    )
  }
  if (usesStoredPoint(args) && didScroll(marks, lookup.currentScroll)) {
    return errorResult(
      'act: the page scrolled since the last screenshot_marks, so its marks are stale. Call screenshot_marks again.',
    )
  }
  const find = (number: number): PageMark | ToolResult =>
    marks.marks.find((mark) => mark.mark === number) ??
    missingMark(number, marks.marks)

  let next: ActArgs | ToolResult = args
  if (args.mark !== undefined) {
    const mark = find(args.mark)
    if ('content' in mark) return mark
    next = await applySourceMark(args, mark, lookup)
    if ('content' in next) return next
  }
  if (args.targetMark !== undefined) {
    const target = find(args.targetMark)
    if ('content' in target) return target
    next = await applyTargetMark(next, target, lookup)
  }
  return next
}

async function markPoint(
  mark: PageMark,
  lookup: MarksLookup,
): Promise<{ x: number; y: number } | ToolResult> {
  if (!lookup.pointOf) return { x: mark.centerX, y: mark.centerY }
  const point = await lookup.pointOf(mark.ref)
  if (!point) {
    return errorResult(
      `act: mark ${mark.mark}'s element is no longer on the page. Call screenshot_marks again.`,
    )
  }
  return point
}

/** Whether both are known and not the same. */
function differ(before: string | undefined, now: string | undefined): boolean {
  return before !== undefined && now !== undefined && before !== now
}

/** Whether the act would use a mark's stored center point rather than its ref. */
function usesStoredPoint(args: ActArgs): boolean {
  if (POINT_KINDS.has(args.kind)) return args.mark !== undefined
  return (
    args.kind === 'drag_at' &&
    (args.mark !== undefined || args.targetMark !== undefined)
  )
}

function didScroll(
  marks: PageMarks,
  now: { x: number; y: number } | undefined,
): boolean {
  if (!now || marks.scrollX === undefined || marks.scrollY === undefined) {
    return false
  }
  return (
    Math.abs(marks.scrollX - now.x) >= 1 || Math.abs(marks.scrollY - now.y) >= 1
  )
}

function missingMark(number: number, marks: PageMark[]): ToolResult {
  const available = marks.map((mark) => mark.mark)
  const listed = available.length
    ? ` (available: ${available.slice(0, 40).join(', ')}${available.length > 40 ? ', …' : ''})`
    : ' (it had no marks)'
  return errorResult(
    `act: mark ${number} is not in the latest screenshot_marks${listed}.`,
  )
}

/** `mark` stands in for the kind's primary target: a ref, a point, or a drag start. */
async function applySourceMark(
  args: ActArgs,
  mark: PageMark,
  lookup: MarksLookup,
): Promise<ActArgs | ToolResult> {
  const { kind } = args
  if (REF_KINDS.has(kind)) {
    if (args.ref || args.fields) {
      return errorResult(
        `act ${kind}: pass either mark or ref/fields, not both.`,
      )
    }
    return { ...args, ref: mark.ref }
  }
  if (POINT_KINDS.has(kind)) {
    if (args.x !== undefined || args.y !== undefined) {
      return errorResult(`act ${kind}: pass either mark or x/y, not both.`)
    }
    const point = await markPoint(mark, lookup)
    if ('content' in point) return point
    return { ...args, x: point.x, y: point.y }
  }
  if (kind === 'drag_at') {
    const point = await markPoint(mark, lookup)
    if ('content' in point) return point
    return { ...args, startX: point.x, startY: point.y }
  }
  return errorResult(
    `act ${kind}: mark does not apply. Use type_at with mark to type into a marked field, or click the mark first.`,
  )
}

/** `targetMark` stands in for the drag destination. */
async function applyTargetMark(
  args: ActArgs,
  target: PageMark,
  lookup: MarksLookup,
): Promise<ActArgs | ToolResult> {
  if (args.kind === 'drag') return { ...args, targetRef: target.ref }
  if (args.kind === 'drag_at') {
    const point = await markPoint(target, lookup)
    if ('content' in point) return point
    return { ...args, endX: point.x, endY: point.y }
  }
  return errorResult(
    `act ${args.kind}: targetMark only applies to drag and drag_at.`,
  )
}

type ActHandler = (
  args: ActArgs,
  input: InputApi,
  env: ActEnv,
) => Promise<ToolResult | undefined>

const ACT_HANDLERS: Record<string, ActHandler> = {
  click: clickRef,
  click_at: clickAt,
  type: typeFocused,
  type_at: typeAt,
  fill,
  press,
  hover,
  hover_at: hoverAt,
  focus,
  check,
  uncheck,
  select,
  scroll,
  drag,
  drag_at: dragAt,
}

async function runKind(
  args: ActArgs,
  input: InputApi,
  env: ActEnv,
): Promise<ToolResult | undefined> {
  const handler = ACT_HANDLERS[args.kind]
  return handler
    ? handler(args, input, env)
    : errorResult(`act: unknown kind "${args.kind}".`)
}

async function clickRef(
  args: ActArgs,
  input: InputApi,
  env: ActEnv,
): Promise<ToolResult | undefined> {
  if (!args.ref) return errorResult('act click: ref is required.')
  noteUnheard(await input.click(args.ref, clickOptions(args)), env)
  return undefined
}

/** Says when a click hit a disabled control; see disabled-click.ts. */
function noteUnheard(
  outcome: Awaited<ReturnType<InputApi['click']>>,
  env: ActEnv,
): void {
  if (outcome?.reached !== false) return
  env.unheard = true
  env.notes.push(
    'This control is disabled, so the browser did not pass the click on to it. Unless the page changed, nothing happened: do what the page needs first (often a required field or choice) or wait until it is enabled, then click again.',
  )
}

async function clickAt(
  args: ActArgs,
  input: InputApi,
  env: ActEnv,
): Promise<ToolResult | undefined> {
  const point = pointFromArgs(args, 'click_at')
  if ('content' in point) return point
  noteUnheard(await input.clickAt(point.x, point.y, clickOptions(args)), env)
  return undefined
}

async function typeFocused(
  args: ActArgs,
  input: InputApi,
  env: ActEnv,
): Promise<ToolResult | undefined> {
  if (args.text === undefined) return errorResult('act type: text is required.')
  await input.type(args.text, env.signal)
  return undefined
}

async function typeAt(
  args: ActArgs,
  input: InputApi,
  env: ActEnv,
): Promise<ToolResult | undefined> {
  const point = pointFromArgs(args, 'type_at')
  if ('content' in point) return point
  if (args.text === undefined)
    return errorResult('act type_at: text is required.')
  await input.typeAt(
    point.x,
    point.y,
    args.text,
    args.clear ?? false,
    env.signal,
  )
  return undefined
}

async function fill(
  args: ActArgs,
  input: InputApi,
  env: ActEnv,
): Promise<ToolResult | undefined> {
  const opts = { clear: args.clear, signal: env.signal }
  if (args.fields) {
    for (const field of args.fields)
      await input.fill(field.ref, field.value, opts)
    return undefined
  }
  if (args.ref && args.value !== undefined) {
    await input.fill(args.ref, args.value, opts)
    return undefined
  }
  return errorResult('act fill: provide fields[] or both ref and value.')
}

async function press(
  args: ActArgs,
  input: InputApi,
): Promise<ToolResult | undefined> {
  if (!args.key) return errorResult('act press: key is required.')
  await input.press(args.key)
  return undefined
}

async function hover(
  args: ActArgs,
  input: InputApi,
): Promise<ToolResult | undefined> {
  if (!args.ref) return errorResult('act hover: ref is required.')
  await input.hover(args.ref)
  return undefined
}

async function hoverAt(
  args: ActArgs,
  input: InputApi,
): Promise<ToolResult | undefined> {
  const point = pointFromArgs(args, 'hover_at')
  if ('content' in point) return point
  await input.hoverAt(point.x, point.y)
  return undefined
}

async function focus(
  args: ActArgs,
  input: InputApi,
): Promise<ToolResult | undefined> {
  if (!args.ref) return errorResult('act focus: ref is required.')
  await input.focus(args.ref)
  return undefined
}

async function check(
  args: ActArgs,
  input: InputApi,
  env: ActEnv,
): Promise<ToolResult | undefined> {
  if (!args.ref) return errorResult('act check: ref is required.')
  const outcome = await input.check(args.ref)
  if (outcome?.checked === false) {
    env.notes.push(
      'It was clicked but still shows unchecked. The site may need longer or refuse it: look at the page before clicking it once more, because a second click may turn it back.',
    )
  }
  return undefined
}

async function uncheck(
  args: ActArgs,
  input: InputApi,
  env: ActEnv,
): Promise<ToolResult | undefined> {
  if (!args.ref) return errorResult('act uncheck: ref is required.')
  const outcome = await input.uncheck(args.ref)
  if (outcome?.checked) {
    env.notes.push(
      'It was clicked but still shows checked. The site may need longer or refuse it (a radio button is only turned off by choosing another one): look at the page before clicking it once more, because a second click may turn it back.',
    )
  } else if (outcome?.checked === null && !outcome.clicked) {
    env.notes.push(
      'Nothing was clicked: this element has no checked state to read. Click it instead and look at the result.',
    )
  }
  return undefined
}

async function select(
  args: ActArgs,
  input: InputApi,
  env: ActEnv,
): Promise<ToolResult | undefined> {
  if (!args.ref || args.value === undefined) {
    return errorResult('act select: ref and value are required.')
  }
  const observer = env.session.observe(env.page)
  const { session, backendNodeId, axParams } = await observer.resolveRef(
    args.ref,
  )
  const outcome = await selectInControl(
    session,
    { press: (key) => input.press(key) },
    backendNodeId,
    args.value,
    axParams ?? {},
  )
  if (!outcome.ok) return selectRefusal(outcome)
  if (outcome.note) env.notes.push(outcome.note)
  return undefined
}

/** A typed select refusal: the code leads the text and is in structuredContent. */
export function selectRefusal(
  outcome: Extract<SelectOutcome, { ok: false }>,
): ToolResult {
  const lines = [`${outcome.code}: ${outcome.message}`]
  if (outcome.matches?.length) {
    lines.push(`Matches: ${outcome.matches.map((m) => `"${m}"`).join(', ')}`)
  }
  if (outcome.options?.length) {
    const total = outcome.optionsTotal
    const more = total !== undefined && total > outcome.options.length
    lines.push(
      `Available options${more ? ` (first ${outcome.options.length} of ${total})` : ''}: ${outcome.options.map((o) => `"${o}"`).join(', ')}`,
    )
    if (more) {
      lines.push(
        `Only the first ${outcome.options.length} of ${total} options are listed; pass the exact label or value to choose another.`,
      )
    }
  }
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    isError: true,
    structuredContent: {
      code: outcome.code,
      ...(outcome.options && { options: outcome.options }),
      ...(outcome.optionsTotal !== undefined && {
        optionsTotal: outcome.optionsTotal,
      }),
      ...(outcome.matches && { matches: outcome.matches }),
    },
  }
}

async function scroll(
  args: ActArgs,
  input: InputApi,
): Promise<ToolResult | undefined> {
  await input.scroll(args.direction ?? 'down', args.amount ?? 3, args.ref)
  return undefined
}

async function drag(
  args: ActArgs,
  input: InputApi,
): Promise<ToolResult | undefined> {
  if (!args.ref || !args.targetRef) {
    return errorResult('act drag: ref and targetRef are required.')
  }
  await input.drag(args.ref, args.targetRef)
  return undefined
}

async function dragAt(
  args: ActArgs,
  input: InputApi,
): Promise<ToolResult | undefined> {
  if (
    args.startX === undefined ||
    args.startY === undefined ||
    args.endX === undefined ||
    args.endY === undefined
  ) {
    return errorResult(
      'act drag_at: startX, startY, endX, and endY are required.',
    )
  }
  await input.dragAt(
    { x: args.startX, y: args.startY },
    { x: args.endX, y: args.endY },
  )
  return undefined
}

function pointFromArgs(
  args: ActArgs,
  kind: string,
): { x: number; y: number } | ToolResult {
  if (args.x === undefined || args.y === undefined) {
    return errorResult(`act ${kind}: x and y are required.`)
  }
  return { x: args.x, y: args.y }
}

function clickOptions(args: ActArgs): { button?: string; clickCount?: number } {
  return {
    ...(args.button && { button: args.button }),
    ...(args.clickCount !== undefined && { clickCount: args.clickCount }),
  }
}
