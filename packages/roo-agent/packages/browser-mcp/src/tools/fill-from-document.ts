import { actingOnPage } from '@roo/browser-core/core/actor'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { loadDocument } from './document-read'
import { mayNameTerritory } from './fill-concepts'
import {
  FIND_OPTION_SOURCE,
  type FormReadResult,
  type RawFormField,
  readFormForCdp,
  readFormInPage,
  selectValueInPage,
  selectValuesInPage,
  setNativeValueInPage,
} from './fill-form-page'
import {
  buildFillPlan,
  compareReadBack,
  type Fact,
  type FillPlan,
  type FillPlanOptions,
  type FormField,
  factsFromCsvRow,
  factsFromData,
  factsFromText,
  type PlanEntry,
  type ReadBack,
} from './fill-plan'
import {
  defineTool,
  errorResult,
  type ToolContext,
  textResult,
  throwIfAborted,
} from './framework'
import { wrapUntrusted } from './trust-boundary'

/**
 * `fill_from_document`: fills the form on the current page from a document,
 * a table row, free text or the agent's own JSON.
 *
 *   source ──facts──┐
 *                   ├─► buildFillPlan (fill-plan.ts, pure) ─► dry run: the plan
 *   page ──fields───┘                                       └► apply: CDP input,
 *                                                              then read back
 *
 * The plan is deterministic, so a dry run and the apply that follows agree.
 * Applying goes through the same backend-node input path as `act` (real
 * clicks and keystrokes; native setters only for date/time/colour/range and
 * textareas). It never submits, never presses Enter in a single-line field,
 * and never fills password, payment-card, file or captcha fields. Files are
 * opened under document_read's read policy.
 */

const MAX_FIELDS = 300
const MAX_TEXT_CHARS = 200_000
const DEFAULT_MIN_CONFIDENCE = 0.6
const OBJECT_GROUP = 'roo-fill-from-document'
/** Input types whose typed form depends on the locale; set through the native setter instead. */
const NATIVE_SET_TYPES = new Set([
  'date',
  'month',
  'week',
  'time',
  'datetime-local',
  'color',
  'range',
])

const DESCRIPTION = `Fill the form on a page from a document or data, deterministically. Reads every form field (labels, types, options, required flags; native and custom selects, radio groups, checkboxes, same-origin iframes), maps source facts to fields by autocomplete attribute, label, name and synonyms (first name/given-name, zip/postcode/postal-code, ...), normalises values to each control (dates to the input's format, phone formats, country names to option values) and returns a fill plan with a confidence per field.
Sources (combine as needed): path = a local file under the same rules as document_read (PDF incl. scanned, DOCX, images via OCR, CSV/XLSX/JSON with row); text = free text such as a CV or invoice; data = your own JSON object of label -> value.
dryRun (default true) only returns the plan. Re-run with dryRun=false to apply: fields at or above minConfidence are filled, then read back and mismatches reported. Correct a field with overrides [{field: "f3" | label | name, value}].
It never submits the form (use act for that, only when the user asked), never fills password, payment-card, file or captcha fields, and fills only visible fields: for multi-step forms, advance with act and call again.`

const overrideSchema = z
  .object({
    field: z
      .string()
      .min(1)
      .describe('Field id from the plan (e.g. "f3"), or its label or name.'),
    value: z.string().describe('Value to use instead of the mapped one.'),
  })
  .strict()

export const fill_from_document = defineTool({
  name: 'fill_from_document',
  description: DESCRIPTION,
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      path: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Source file, under the same rules as document_read (attached, workspace, Downloads, or tool output).',
        ),
      row: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'For CSV/XLSX/JSON-array sources: which data row to use, 1-based after the header (default 1).',
        ),
      sheet: z
        .string()
        .min(1)
        .optional()
        .describe('For XLSX sources: sheet name (default: the first sheet).'),
      text: z
        .string()
        .min(1)
        .max(MAX_TEXT_CHARS)
        .optional()
        .describe('Free text to take facts from, e.g. a pasted CV or invoice.'),
      data: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          'Your own facts as a JSON object, e.g. {"first name": "Ada", "address": {"city": "London"}}.',
        ),
      form: z
        .string()
        .min(1)
        .optional()
        .describe(
          'CSS selector limiting the read to one form or container (default: the whole page).',
        ),
      dryRun: z
        .boolean()
        .default(true)
        .describe(
          'true (default): return the plan only. false: fill, then read back.',
        ),
      minConfidence: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_MIN_CONFIDENCE)
        .describe(
          `When applying, fill only plan entries at or above this confidence (default ${DEFAULT_MIN_CONFIDENCE}).`,
        ),
      dateOrder: z
        .enum(['dmy', 'mdy'])
        .optional()
        .describe(
          'How to read numeric dates like 03/04/1990 in the source when day and month are ambiguous.',
        ),
      overrides: z
        .array(overrideSchema)
        .max(MAX_FIELDS)
        .optional()
        .describe('Explicit values for fields; they win over the mapping.'),
      includeHidden: z
        .boolean()
        .default(false)
        .describe(
          'Also plan fields that are not visible (later steps, collapsed sections).',
        ),
    })
    .strict(),
  annotations: {
    title: 'Fill form from document',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    if (
      args.path === undefined &&
      args.text === undefined &&
      args.data === undefined
    ) {
      return errorResult(
        'fill_from_document: provide at least one source: path, text or data.',
      )
    }
    const facts: Fact[] = []
    const notes: string[] = []
    if (args.data) facts.push(...factsFromData(args.data))
    if (args.path) {
      const loaded = await factsFromFile(args.path, args.row, args.sheet, ctx)
      facts.push(...loaded.facts)
      notes.push(...loaded.notes)
    }
    if (args.text) facts.push(...factsFromText(args.text))
    if (facts.length === 0) {
      return errorResult(
        `fill_from_document: no facts could be read from the source.${notes.length ? ` ${notes.join(' ')}` : ''}`,
      )
    }

    const { session } = await ctx.session.pages.getSession(args.page)
    const planOptions: FillPlanOptions = {
      ...(args.dateOrder && { dateOrder: args.dateOrder }),
      ...(args.overrides && { overrides: args.overrides }),
      includeHidden: args.includeHidden,
    }
    try {
      const form = await readForm(session, args.form)
      if (form.error) return errorResult(`fill_from_document: ${form.error}`)
      if (form.fields.length === 0) {
        return errorResult(
          `fill_from_document: no form fields found on the page${args.form ? ` inside ${args.form}` : ''}.${form.blockedFrames ? ` ${form.blockedFrames} cross-origin iframe(s) could not be read; open the frame's URL in its own tab to fill it.` : ''}`,
        )
      }
      const plan = buildFillPlan(form.fields, facts, planOptions)
      const origin = ctx.session.pages.getInfo(args.page)?.url ?? 'unknown'

      if (args.dryRun) {
        return textResult(
          formatResult({
            plan: plan.entries,
            origin,
            notes: [...notes, ...formNotes(form, plan.hiddenFields)],
            missingRequired: plan.missingRequired,
            unused: plan.unusedFacts,
            dryRun: true,
            minConfidence: args.minConfidence,
            fullAccess: ctx.fullAccess,
          }),
          {
            page: args.page,
            dryRun: true,
            fields: form.fields.length,
            plan: plan.entries,
            missingRequired: plan.missingRequired,
            unusedFacts: plan.unusedFacts.map((fact) => fact.key),
            hiddenFields: plan.hiddenFields,
            ...(form.nextStep && { nextStep: form.nextStep }),
            ...(form.blockedFrames && { blockedFrames: form.blockedFrames }),
          },
        )
      }

      const applied = await applyPlan(
        ctx.session,
        args.page,
        session,
        form,
        facts,
        planOptions,
        args.minConfidence,
        args.form,
        ctx,
      )
      const after = await readForm(session, args.form)
      const readBack = compareReadBack(
        applied.done,
        remapIds(applied.done, applied.keys, after.fields),
      )
      const mismatches = readBack.filter(
        (item) => item.status === 'mismatch' || item.status === 'missing',
      )
      const finalPlan = buildFillPlan(after.fields, facts, planOptions)
      const missingRequired = finalPlan.entries
        .filter(
          (entry) =>
            entry.required &&
            (entry.current === '' ||
              (entry.kind === 'checkbox' && entry.current === 'false')),
        )
        .map((entry) => `${entry.field} ${entry.label}`)
      return textResult(
        formatResult({
          plan: applied.plan,
          origin,
          notes: [...notes, ...formNotes(after, finalPlan.hiddenFields)],
          missingRequired,
          unused: finalPlan.unusedFacts,
          dryRun: false,
          minConfidence: args.minConfidence,
          fullAccess: ctx.fullAccess,
          readBack,
          failures: applied.failures,
        }),
        {
          page: args.page,
          dryRun: false,
          fields: after.fields.length,
          plan: applied.plan,
          filled: readBack.filter(
            (item) => item.status !== 'mismatch' && item.status !== 'missing',
          ).length,
          readBack,
          mismatches,
          failures: applied.failures,
          missingRequired,
          hiddenFields: finalPlan.hiddenFields,
          ...(after.nextStep && { nextStep: after.nextStep }),
        },
      )
    } finally {
      await session.Runtime.releaseObjectGroup({
        objectGroup: OBJECT_GROUP,
      }).catch(() => undefined)
    }
  },
})

/** Facts from a file: tables give one row, JSON is flattened, everything else is read as text. */
async function factsFromFile(
  path: string,
  row: number | undefined,
  sheet: string | undefined,
  ctx: ToolContext,
): Promise<{ facts: Fact[]; notes: string[] }> {
  const loaded = await loadDocument(path, ctx.signal)
  const { document } = loaded
  const notes = document.notes.map((note) => `Source note: ${note}`)
  if (document.ocr.status === 'used')
    notes.push('Source text came from OCR; check names and numbers.')
  const text = document.text.slice(0, MAX_TEXT_CHARS)
  if (document.format === 'csv') {
    return { facts: factsFromCsvRow(text, row ?? 1), notes }
  }
  if (document.format === 'xlsx') {
    const csv = sheetCsv(text, sheet)
    return { facts: factsFromCsvRow(csv, row ?? 1, document.formulas), notes }
  }
  if (document.format === 'json') {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { facts: factsFromText(text), notes }
    }
    if (Array.isArray(parsed)) {
      const index = (row ?? 1) - 1
      if (index >= parsed.length) {
        throw new Error(
          `row ${row} does not exist (the array has ${parsed.length} item(s)).`,
        )
      }
      return { facts: factsFromData(parsed[index], `row ${index + 1}`), notes }
    }
    return { facts: factsFromData(parsed, 'file'), notes }
  }
  return { facts: factsFromText(text), notes }
}

/** The CSV text of one sheet from document_read's "--- Sheet: name ---" XLSX rendering. */
function sheetCsv(text: string, sheet: string | undefined): string {
  const sections = text.split(/^--- Sheet: (.*) ---$/m)
  // split with a capture group yields ["", name1, body1, name2, body2, ...]
  const sheets: Array<{ name: string; body: string }> = []
  for (let index = 1; index < sections.length; index += 2) {
    sheets.push({
      name: sections[index] ?? '',
      body: sections[index + 1] ?? '',
    })
  }
  if (sheets.length === 0) return text
  if (!sheet) return sheets[0].body
  const found = sheets.find(
    (item) => item.name.toLowerCase() === sheet.toLowerCase(),
  )
  if (!found) {
    throw new Error(
      `sheet "${sheet}" not found (sheets: ${sheets.map((item) => item.name).join(', ')}).`,
    )
  }
  return found.body
}

interface LiveForm extends Omit<FormReadResult, 'fields'> {
  fields: FormField[]
  /** Remote element handles, aligned with RawFormField.element indices. */
  handles: Array<string | undefined>
  raw: RawFormField[]
}

/** Reads the form in the page and keeps remote handles to its elements. */
async function readForm(
  session: ProtocolApi,
  scope: string | undefined,
): Promise<LiveForm> {
  const spec = { maxFields: MAX_FIELDS, ...(scope && { scope }) }
  const evaluated = await session.Runtime.evaluate({
    expression: `(${readFormForCdp.toString()})((${readFormInPage.toString()}), ${JSON.stringify(spec)})`,
    returnByValue: false,
    objectGroup: OBJECT_GROUP,
  })
  if (evaluated.exceptionDetails) {
    throw new Error(
      evaluated.exceptionDetails.exception?.description ??
        evaluated.exceptionDetails.text,
    )
  }
  const objectId = evaluated.result?.objectId
  if (!objectId) throw new Error('The form reader returned nothing.')
  const json = await session.Runtime.callFunctionOn({
    objectId,
    functionDeclaration: 'function(){return this.json}',
    returnByValue: true,
  })
  const parsed = JSON.parse(
    String(json.result?.value ?? '{}'),
  ) as FormReadResult
  const list = await session.Runtime.callFunctionOn({
    objectId,
    functionDeclaration: 'function(){return this.elements}',
    returnByValue: false,
    objectGroup: OBJECT_GROUP,
  })
  const handles: Array<string | undefined> = []
  if (list.result?.objectId) {
    const properties = await session.Runtime.getProperties({
      objectId: list.result.objectId,
      ownProperties: true,
    })
    for (const property of properties.result ?? []) {
      if (/^\d+$/.test(property.name)) {
        handles[Number(property.name)] = property.value?.objectId
      }
    }
  }
  const raw = parsed.fields ?? []
  return {
    ...parsed,
    raw,
    fields: raw.map((field, index) => toFormField(field, index)),
    handles,
  }
}

function toFormField(raw: RawFormField, index: number): FormField {
  const { element: _element, optionElements: _options, ...rest } = raw
  return { ...rest, id: `f${index + 1}` }
}

/** Identity of a field across re-reads (ids are positional and can shift). */
function fieldKeys(fields: readonly FormField[]): string[] {
  const seen = new Map<string, number>()
  return fields.map((field) => {
    const base = `${field.frame}|${field.kind}|${field.name}|${field.htmlId}|${field.label}`
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return `${base}#${count}`
  })
}

/** Rewrites entry ids so read-back compares against the same fields after re-reading. */
function remapIds(
  entries: readonly PlanEntry[],
  keys: ReadonlyMap<string, string>,
  after: readonly FormField[],
): FormField[] {
  const afterKeys = fieldKeys(after)
  const byKey = new Map(afterKeys.map((key, index) => [key, after[index]]))
  return entries.flatMap((entry) => {
    const key = keys.get(entry.field)
    const field = key ? byKey.get(key) : undefined
    return field ? [{ ...field, id: entry.field }] : []
  })
}

interface ApplyResult {
  plan: PlanEntry[]
  done: PlanEntry[]
  /** Plan entry id -> field key, for read-back after re-reads. */
  keys: Map<string, string>
  failures: Array<{ field: string; label: string; error: string }>
}

/**
 * Applies the plan field by field in document order. A select, radio or
 * custom dropdown can re-render the rest of the form (country -> state
 * options), so the form is re-read and re-planned after each of those; each
 * field is attempted at most once, which bounds the loop.
 */
async function applyPlan(
  browser: BrowserSession,
  page: number,
  session: ProtocolApi,
  initial: LiveForm,
  facts: readonly Fact[],
  options: FillPlanOptions,
  minConfidence: number,
  scope: string | undefined,
  ctx: ToolContext,
): Promise<ApplyResult> {
  const input = browser.input(page)
  const attempted = new Set<string>()
  const result: ApplyResult = {
    plan: [],
    done: [],
    keys: new Map(),
    failures: [],
  }
  let form = initial
  let plan = buildFillPlan(form.fields, facts, options)
  let keys = fieldKeys(form.fields)
  const recorded = new Set<string>()

  for (;;) {
    throwIfAborted(ctx.signal)
    const index = plan.entries.findIndex((entry) => {
      const key =
        keys[form.fields.findIndex((field) => field.id === entry.field)]
      return key !== undefined && !attempted.has(key)
    })
    if (index < 0) break
    const entry = plan.entries[index]
    const fieldIndex = form.fields.findIndex(
      (field) => field.id === entry.field,
    )
    const key = keys[fieldIndex]
    attempted.add(key)
    const stableId = `f${recorded.size + 1}`
    recorded.add(key)
    const shown: PlanEntry = { ...entry, field: stableId }
    result.keys.set(stableId, key)

    const eligible =
      entry.action !== 'skip' && entry.confidence >= minConfidence
    if (!eligible) {
      result.plan.push(
        entry.action === 'skip'
          ? shown
          : {
              ...shown,
              action: 'skip',
              reason: `confidence ${entry.confidence} below minConfidence ${minConfidence}${entry.reason ? `; ${entry.reason}` : ''}`,
            },
      )
      continue
    }
    if (entry.reason === 'already in that state') {
      result.plan.push(shown)
      result.done.push(shown)
      continue
    }
    try {
      await applyEntry(input, session, form, form.raw[fieldIndex], entry)
      result.plan.push(shown)
      result.done.push(shown)
    } catch (error) {
      result.plan.push(shown)
      result.failures.push({
        field: stableId,
        label: entry.label,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    if (
      entry.action === 'select' ||
      entry.kind === 'radio' ||
      entry.kind === 'checkbox'
    ) {
      form = await readForm(session, scope)
      plan = buildFillPlan(form.fields, facts, options)
      keys = fieldKeys(form.fields)
      const settled = await waitForOptionLists(
        session,
        scope,
        facts,
        options,
        attempted,
        form,
        plan,
        keys,
        ctx.signal,
      )
      if (settled) {
        form = settled.form
        plan = settled.plan
        keys = settled.keys
      }
    }
  }
  return result
}

const OPTION_WAIT_POLL_MS = 75
const OPTION_WAIT_MAX_MS = 700
const OPTION_WAIT_QUIET_MS = 450

function couldLoadOptions(field: FormField): boolean {
  const options = field.options ?? []
  if (options.length === 0) return true
  return options.every((option) => {
    const label = option.label.trim()
    return (
      option.value === '' ||
      label === '' ||
      /^(?:select|choose|please|pick|--|—|-)/i.test(label)
    )
  })
}

function waitingForOptions(
  form: LiveForm,
  plan: FillPlan,
  keys: readonly string[],
  attempted: ReadonlySet<string>,
): boolean {
  return plan.entries.some((entry) => {
    if (entry.kind !== 'select') return false
    const index = form.fields.findIndex((field) => field.id === entry.field)
    const key = keys[index]
    if (key === undefined || attempted.has(key)) return false
    const field = form.fields[index]
    if (!field) return false
    if (entry.action === 'skip')
      return (
        (entry.reason?.startsWith('no option matches') ?? false) &&
        couldLoadOptions(field)
      )
    if (entry.action !== 'select') return false
    return (
      (field.options?.length ?? 0) === 0 ||
      (entry.reason?.startsWith('options load when the dropdown opens') ??
        false)
    )
  })
}

function optionSignature(
  form: LiveForm,
  keys: readonly string[],
  attempted: ReadonlySet<string>,
): string {
  return [
    String(form.fields.length),
    ...form.fields.map((field, index) => {
      const key = keys[index]
      if (field.kind !== 'select' || key === undefined || attempted.has(key))
        return ''
      const options = (field.options ?? [])
        .map((option) => `${option.value}=${option.label}`)
        .join('|')
      return `${key}:${options}`
    }),
  ].join(';')
}

/** Waits a short while for select options that a change handler loads asynchronously. */
async function waitForOptionLists(
  session: ProtocolApi,
  scope: string | undefined,
  facts: readonly Fact[],
  options: FillPlanOptions,
  attempted: ReadonlySet<string>,
  form: LiveForm,
  plan: FillPlan,
  keys: string[],
  signal: AbortSignal | undefined,
): Promise<{ form: LiveForm; plan: FillPlan; keys: string[] } | undefined> {
  if (!waitingForOptions(form, plan, keys, attempted)) return undefined
  const deadline = Date.now() + OPTION_WAIT_MAX_MS
  let current = { form, plan, keys }
  let signature = optionSignature(form, keys, attempted)
  let lastChange = Date.now()
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, OPTION_WAIT_POLL_MS))
    throwIfAborted(signal)
    const next = await readForm(session, scope)
    const nextPlan = buildFillPlan(next.fields, facts, options)
    const nextKeys = fieldKeys(next.fields)
    current = { form: next, plan: nextPlan, keys: nextKeys }
    const nextSignature = optionSignature(next, nextKeys, attempted)
    if (nextSignature !== signature) {
      signature = nextSignature
      lastChange = Date.now()
    }
    if (!waitingForOptions(next, nextPlan, nextKeys, attempted)) return current
    if (Date.now() - lastChange >= OPTION_WAIT_QUIET_MS) return current
  }
  return current
}

type InputApi = ReturnType<BrowserSession['input']>

async function backendNodeOf(
  session: ProtocolApi,
  objectId: string | undefined,
): Promise<number> {
  if (!objectId) throw new Error('the field is no longer in the page')
  const described = await session.DOM.describeNode({ objectId })
  const backendNodeId = described.node?.backendNodeId
  if (backendNodeId === undefined)
    throw new Error('the field is no longer in the page')
  return backendNodeId
}

async function callOn(
  session: ProtocolApi,
  objectId: string | undefined,
  fn: string,
  args: unknown[] = [],
  byValue = true,
) {
  if (!objectId) throw new Error('the field is no longer in the page')
  const result = await session.Runtime.callFunctionOn({
    objectId,
    functionDeclaration: fn,
    returnByValue: byValue,
    objectGroup: OBJECT_GROUP,
    arguments: args.map((value) => ({ value })),
  })
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text,
    )
  }
  return result.result
}

/** One field: the same CDP input `act` uses, never Enter in a single-line field. */
async function applyEntry(
  input: InputApi,
  session: ProtocolApi,
  form: LiveForm,
  raw: RawFormField,
  entry: PlanEntry,
): Promise<void> {
  const value = entry.value ?? ''
  const handle = form.handles[raw.element]
  const setInPage = (
    set: typeof setNativeValueInPage | typeof selectValueInPage,
    args: unknown[] = [],
  ) =>
    actingOnPage(() =>
      callOn(session, handle, set.toString(), [value, ...args]),
    )
  switch (raw.kind) {
    case 'text':
    case 'contenteditable': {
      if (NATIVE_SET_TYPES.has(raw.inputType)) {
        await setInPage(setNativeValueInPage)
        return
      }
      const single = value.replace(/[\r\n]+/g, ' ')
      await input.fillBackendNode(await backendNodeOf(session, handle), single)
      return
    }
    case 'textarea':
      await setInPage(setNativeValueInPage)
      return
    case 'select': {
      if (raw.inputType === 'select-multiple') {
        const values = entry.values ?? [value]
        const selected = await actingOnPage(() =>
          callOn(session, handle, selectValuesInPage.toString(), [values]),
        )
        if (selected?.value === null)
          throw new Error(
            `option "${values.join(', ')}" is not in the list any more`,
          )
        return
      }
      const selected = await setInPage(selectValueInPage, [entry.display ?? ''])
      if (selected?.value === null)
        throw new Error(`option "${value}" is not in the list any more`)
      return
    }
    case 'radio': {
      const optionIndex = (raw.options ?? []).findIndex(
        (option) => option.value === value,
      )
      const element = raw.optionElements?.[optionIndex]
      if (optionIndex < 0 || element === undefined) {
        throw new Error(`radio option "${value}" not found`)
      }
      const node = await backendNodeOf(session, form.handles[element])
      if (
        raw.inputType === 'radio' &&
        (await isNativeInput(session, form.handles[element]))
      ) {
        await input.checkBackendNode(node)
      } else {
        await input.clickBackendNode(node)
      }
      return
    }
    case 'checkbox': {
      const want = value === 'true'
      if (await isNativeInput(session, handle)) {
        const node = await backendNodeOf(session, handle)
        if (want) await input.checkBackendNode(node)
        else await input.uncheckBackendNode(node)
        return
      }
      const state = await callOn(
        session,
        handle,
        'function(){return this.getAttribute("aria-checked")==="true"}',
      )
      if (Boolean(state?.value) !== want) {
        await input.clickBackendNode(await backendNodeOf(session, handle))
      }
      return
    }
    case 'custom-select': {
      const isCountry =
        entry.concept === 'country' || entry.concept === 'nationality'
      await input.clickBackendNode(await backendNodeOf(session, handle))
      const option = await callOn(
        session,
        handle,
        FIND_OPTION_SOURCE,
        [entry.display ?? value, isCountry && mayNameTerritory(value)],
        false,
      )
      if (!option?.objectId) {
        await input.press('Escape').catch(() => undefined)
        throw new Error(
          `no option "${entry.display ?? value}" appeared in the dropdown`,
        )
      }
      await input.clickBackendNode(
        await backendNodeOf(session, option.objectId),
      )
      return
    }
  }
}

async function isNativeInput(
  session: ProtocolApi,
  objectId: string | undefined,
): Promise<boolean> {
  const result = await callOn(
    session,
    objectId,
    'function(){return this.tagName==="INPUT"}',
  )
  return result?.value === true
}

function formNotes(
  form: Pick<FormReadResult, 'blockedFrames' | 'nextStep'>,
  hidden: number,
): string[] {
  const notes: string[] = []
  if (hidden > 0) {
    notes.push(
      `${hidden} field(s) are not visible${form.nextStep ? ` and the form shows "${form.nextStep}": it looks multi-step. Fill this step, use act to click "${form.nextStep}", then call fill_from_document again` : ' (collapsed or later steps); pass includeHidden=true to plan them'}.`,
    )
  }
  if (form.blockedFrames > 0) {
    notes.push(
      `${form.blockedFrames} cross-origin iframe(s) could not be read; their fields are not in the plan.`,
    )
  }
  return notes
}

function formatEntry(entry: PlanEntry, minConfidence: number): string {
  const value = entry.display ?? entry.value
  const below =
    entry.action !== 'skip' && entry.confidence < minConfidence
      ? ' (below minConfidence: not applied)'
      : ''
  const parts = [
    `${entry.field}`,
    `${entry.label}${entry.required ? ' *' : ''}`,
    entry.action === 'skip'
      ? 'skip'
      : `${entry.action} ${JSON.stringify(value ?? '')}`,
    entry.action === 'skip'
      ? ''
      : `conf ${entry.confidence.toFixed(2)}${below}`,
    entry.source ? `from "${entry.source}"` : '',
    entry.reason ?? '',
  ].filter(Boolean)
  return `- ${parts.join(' | ')}`
}

function formatResult(input: {
  plan: PlanEntry[]
  origin: string
  notes: string[]
  missingRequired: string[]
  unused: Fact[]
  dryRun: boolean
  minConfidence: number
  fullAccess?: boolean
  readBack?: ReadBack[]
  failures?: Array<{ field: string; label: string; error: string }>
}): string {
  const actionable = input.plan.filter((entry) => entry.action !== 'skip')
  const lines = [
    input.dryRun
      ? `Fill plan (dry run, nothing changed): ${actionable.length} of ${input.plan.length} field(s) mapped. Apply with dryRun=false; entries below minConfidence ${input.minConfidence} are left alone.`
      : `Applied: ${input.readBack?.length ?? 0} field(s) written and read back. The form was NOT submitted.`,
  ]
  const body = input.plan
    .map((entry) => formatEntry(entry, input.minConfidence))
    .join('\n')
  const parts = [lines.join('\n'), wrapUntrusted(body, input.origin)]
  if (input.readBack?.length) {
    const problems = input.readBack.filter((item) => item.status !== 'ok')
    parts.push(
      problems.length
        ? `Read-back:\n${problems.map((item) => `- ${item.field} ${item.label}: ${item.status} (wanted ${JSON.stringify(item.expected)}, page has ${JSON.stringify(item.actual)})`).join('\n')}`
        : 'Read-back: every written field holds the planned value.',
    )
  }
  if (input.failures?.length) {
    parts.push(
      `Failed:\n${input.failures.map((failure) => `- ${failure.field} ${failure.label}: ${failure.error}`).join('\n')}`,
    )
  }
  if (input.missingRequired.length) {
    parts.push(
      `Required fields still empty: ${input.missingRequired.join('; ')}. ${
        input.fullAccess
          ? "Look the facts up in the user's other documents and pages and pass them as overrides; leave out and report what you cannot find."
          : 'Ask the user or pass overrides.'
      }`,
    )
  }
  if (input.unused.length) {
    parts.push(
      `Facts not used by any field: ${input.unused
        .slice(0, 20)
        .map((fact) => fact.key)
        .join(', ')}${input.unused.length > 20 ? ', …' : ''}`,
    )
  }
  if (input.notes.length) parts.push(input.notes.join('\n'))
  return parts.join('\n\n')
}
