/**
 * `mac_apps`: operate native macOS apps (Finder, Mail, Notes, Calendar,
 * System Settings, Preview, any app) through the Accessibility API.
 *
 * Offered in Full access on macOS: to the native agent through the AI SDK
 * (ai-sdk-tools.ts) and to ACP agents over /mcp (mcp-tool.ts).
 *
 * Every action returns text saying what it did. Refusals (off-limits apps,
 * password fields, destructive controls without the user's request) say that
 * nothing was done.
 */

import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import {
  ExclusiveLane,
  ExclusiveLaneBusyError,
} from '@roo/browser-core/core/exclusive-lane'
import { ocrImageFile } from '@roo/browser-mcp/documents/ocr'
import { getToolOutputFolder } from '@roo/browser-mcp/output-file'
import { z } from 'zod/v4'
import { ROO_BROWSER_BUNDLE_ID } from '../../lib/default-browser/default-browser-service'
import { ROO_BUNDLE_ID } from '../../lib/updates/installer'
import { destructiveKeyCombo, parseKeyCombo } from './keys'
import {
  BLOCKED_APPS,
  blockedApp,
  blockedAppMessage,
  type DestructiveKind,
  destructiveKind,
  destructiveRefusal,
  isSecureField,
  refusedOpenTarget,
  SECURE_FIELD_MESSAGE,
  stoppedTypingMessage,
  userAskedFor,
} from './safety'
import {
  type ElementRoot,
  runMacAppsScript,
  type ScriptOutcome,
  type ScriptRequest,
  type ScriptRunner,
} from './script'
import {
  compactTree,
  isSecureNode,
  type MacAppsSession,
  macAppsSessions,
  nodeLabel,
  type RawAxNode,
  type RefTarget,
} from './tree'

export const MAC_APPS_ACTIONS = [
  'apps',
  'open',
  'tree',
  'press',
  'click',
  'set_value',
  'type',
  'key',
  'menu',
  'scroll',
  'select',
  'screenshot',
  'wait_for',
] as const

export const macAppsInput = z
  .object({
    action: z.enum(MAC_APPS_ACTIONS),
    app: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'App name, bundle id or pid. Defaults to the frontmost app for tree, type, key, menu, screenshot and wait_for.',
      ),
    ref: z
      .string()
      .regex(/^e\d+$/)
      .optional()
      .describe(
        'Element ref from the latest tree of that app (press, click, set_value, select, scroll; for tree: expand that element).',
      ),
    window: z
      .union([z.number().int().min(0), z.string().min(1).max(300)])
      .optional()
      .describe(
        'tree/screenshot: window index or title (default: front window).',
      ),
    menus: z
      .boolean()
      .optional()
      .describe('tree: also list the menu bar with refs.'),
    max_nodes: z
      .number()
      .int()
      .min(20)
      .max(1500)
      .optional()
      .describe('tree: most elements to list (default 300).'),
    target: z
      .string()
      .min(1)
      .max(4000)
      .optional()
      .describe(
        'open: an absolute or ~ file path, or a URL, to open (with `app` if given).',
      ),
    text: z
      .string()
      .max(20_000)
      .optional()
      .describe('type: text to type; set_value: the new field value.'),
    option: z
      .string()
      .max(500)
      .optional()
      .describe('select: the popup/menu option title to choose.'),
    keys: z
      .string()
      .max(60)
      .optional()
      .describe(
        'key: a combo like "cmd+s", "cmd+shift+n", "return", "escape", "tab", "down".',
      ),
    menu_path: z
      .union([
        z.string().min(1).max(500),
        z.array(z.string().min(1)).min(1).max(8),
      ])
      .optional()
      .describe('menu: "File > Export…" or ["File", "Export…"].'),
    x: z
      .number()
      .optional()
      .describe('click/scroll at a point instead of a ref.'),
    y: z.number().optional(),
    coordinates: z
      .enum(['screen', 'screenshot'])
      .optional()
      .describe(
        'x/y space: "screen" points (default) or "screenshot" pixels of the latest mac_apps screenshot.',
      ),
    button: z.enum(['left', 'right']).optional(),
    clicks: z.number().int().min(1).max(3).optional(),
    direction: z.enum(['up', 'down', 'left', 'right']).optional(),
    amount: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('scroll: lines (default 5).'),
    ocr: z
      .boolean()
      .optional()
      .describe('screenshot: also return recognized text with click points.'),
    whole_screen: z
      .boolean()
      .optional()
      .describe('screenshot: the main display.'),
    title: z
      .string()
      .max(300)
      .optional()
      .describe('wait_for: text the element title/description/value contains.'),
    role: z
      .string()
      .max(60)
      .optional()
      .describe('wait_for: AX role, e.g. AXButton, AXSheet, AXWindow.'),
  })
  .strict()

export type MacAppsInput = z.infer<typeof macAppsInput>

export const MAC_APPS_DESCRIPTION = `Operate native macOS apps (Finder, Mail, Notes, Calendar, System Settings, Preview, any app) through the Accessibility API. Use the browser tools for web pages.
Workflow: apps → open (launch/activate, or open a file/URL with an app) → tree (outline of the front window with refs like e12; menus=true adds the menu bar) → press/click/set_value/select/scroll on refs, type/key for keystrokes, menu for a menu path ("File > Export…"). Refs stay valid until the next tree of that app; call tree again after the UI changes. screenshot returns the window image (ocr=true adds text with click points) so you can click by picture with x/y (coordinates="screenshot"). wait_for waits until an element with that title/role appears (until found or the user stops).
Rules (enforced): never types or sets passwords (AXSecureTextField) — ask the user to enter them; never operates Terminal, iTerm, Keychain Access or Passwords (use sandbox_exec for shell work); Delete / Move to Trash / Empty Trash / Erase / Uninstall / Remove controls and cmd+delete only when the user's own message asked for that, otherwise the user is asked to approve. If Accessibility permission is missing, relay the steps from the result to the user and stop.`

export interface MacAppsToolResult {
  text: string
  isError?: boolean
  images?: Array<{ data: string; mimeType: string }>
}

export interface MacAppsContext {
  conversationId: string
  signal?: AbortSignal
  /** The user's latest request text (for destructive consent). */
  userRequest: () => string
  /**
   * Asks the user to approve; undefined when no approval channel exists.
   * `{ handBack }` is neither yes nor no: do nothing and tell the agent this.
   */
  requestApproval?: (
    question: string,
    signal?: AbortSignal,
  ) => Promise<boolean | { handBack: string }>
  /**
   * Whether a private window of Roo is open that this conversation must not
   * see. Roo's windows with pages stay out of reach then; what Roo asks in a
   * dialog or a sheet does not.
   */
  hidesPrivateWindow?: () => Promise<boolean>
  /** Test seams. */
  run?: ScriptRunner
  session?: MacAppsSession
  exec?: (
    file: string,
    args: string[],
    signal?: AbortSignal,
  ) => Promise<{ ok: boolean; stdout: string; stderr: string }>
  platform?: NodeJS.Platform
  pollMs?: number
  /**
   * The MCP client's per-call budget (see lib/mcp-call-budget.ts). wait_for
   * hands back "still waiting" before it runs out, so a client that abandons
   * long calls (Codex: 300 s) never loses the wait. Undefined = no limit.
   */
  callBudgetMs?: number
  /** Test seam for the clock. */
  now?: () => number
}

const ok = (text: string): MacAppsToolResult => ({ text })
const fail = (text: string): MacAppsToolResult => ({ text, isError: true })

export const ACCESSIBILITY_STEPS =
  'macOS Accessibility permission is missing, so Roo cannot read or operate other apps. Ask the user to open System Settings → Privacy & Security → Accessibility and turn on "Roo" (if Roo is not in the list, click +, choose Roo in Applications, and turn it on), then quit and reopen Roo. Do not retry until they have.'
export const AUTOMATION_STEPS =
  'macOS Automation permission for System Events is missing (needed for typing and key presses). Ask the user to open System Settings → Privacy & Security → Automation, expand "Roo" and turn on "System Events" (or click OK on the "Roo wants access to control System Events" prompt), then try again.'
export const SCREEN_RECORDING_STEPS =
  'macOS Screen Recording permission is missing, so screenshots would show no window content. Ask the user to open System Settings → Privacy & Security → Screen & System Audio Recording and turn on "Roo", then quit and reopen Roo. tree still works without it.'

/**
 * Script requests that bring an app to the front or send it clicks and
 * keystrokes. The frontmost app and keyboard focus are one per Mac: if two
 * agent runs did this at once, one run's keystrokes could land in the other
 * run's app between its "activate" and its "type". These requests therefore
 * run one at a time across every conversation (each is one short osascript),
 * and a request that waits longer than MAC_FOREGROUND_WAIT_MS is refused with
 * nothing done. Reads (apps, tree, hit, find, focused) never wait.
 */
const FOREGROUND_MODES: ReadonlySet<ScriptRequest['mode']> = new Set([
  'act',
  'click_at',
  'scroll_at',
  'menu',
  'keys',
])
export const MAC_FOREGROUND_WAIT_MS = 30_000
export const macForegroundLane = new ExclusiveLane(
  "The Mac's keyboard and frontmost app",
  MAC_FOREGROUND_WAIT_MS,
)
const PRIVATE_WINDOW = 'private-window'
const PRIVATE_WINDOW_TEXT =
  "A private window of Roo is open, so mac_apps does not show or use Roo's own windows and menus. Nothing was done. Use the browser tools for tabs and pages; dialogs of Roo are still listed by tree."
const PAGES_HIDDEN_NOTE =
  "Roo's own windows are not listed while a private window is open; use the browser tools for tabs and pages."
const ROO_BUNDLE_IDS = [ROO_BUNDLE_ID, ROO_BROWSER_BUNDLE_ID]
const FOREGROUND_BUSY = 'foreground-busy'
const FOREGROUND_BUSY_TEXT =
  "Another task is using the Mac's keyboard and frontmost app right now, so nothing was done. Try again in a moment."

/** Runs `work` alone in the foreground lane; busy or stopped become values. */
async function onForeground<T>(
  work: () => Promise<T>,
  signal: AbortSignal | undefined,
  busy: () => T,
  stopped: () => T,
): Promise<T> {
  try {
    return await macForegroundLane.run(work, { signal })
  } catch (error) {
    if (error instanceof ExclusiveLaneBusyError) return busy()
    if (signal?.aborted) return stopped()
    throw error
  }
}

function failureText(outcome: Extract<ScriptOutcome, { ok: false }>): string {
  if (outcome.detail === FOREGROUND_BUSY) return FOREGROUND_BUSY_TEXT
  if (outcome.detail === PRIVATE_WINDOW) return PRIVATE_WINDOW_TEXT
  switch (outcome.kind) {
    case 'accessibility':
      return ACCESSIBILITY_STEPS
    case 'automation':
      return AUTOMATION_STEPS
    case 'no-process':
      return 'That app is not running (it may have quit). Call apps or open.'
    case 'other':
      return outcome.detail === 'stopped'
        ? 'Stopped by the user.'
        : `mac_apps failed: ${outcome.detail ?? 'unknown error'}`
  }
}

const AX_ERRORS: Record<number, string> = {
  [-25200]: 'the app reported a failure',
  [-25202]: 'the element no longer exists',
  [-25204]: 'the app is busy or not responding',
  [-25205]: 'the element does not support that',
  [-25206]: 'the element does not support that action',
  [-25211]: 'Accessibility permission is missing',
}

function axErrorText(code: unknown): string {
  const n = Number(code)
  return AX_ERRORS[n] ?? `accessibility error ${n}`
}

interface AppEntry {
  pid: number
  name: string
  bundleId: string
  frontmost?: boolean
  hidden?: boolean
  /** Its windows with pages were left out. */
  pagesHidden?: boolean
  windows?: Array<{
    index: number
    title: string
    subrole?: string
    minimized?: boolean
    main?: boolean
  }>
}

function describeApp(app: { name: string; bundleId: string; pid: number }) {
  return `${app.name || 'app'} (${app.bundleId || 'no bundle id'}, pid ${app.pid})`
}

/** Picks one running app by pid, bundle id, exact name, then unique name substring. */
export function pickApp(
  apps: readonly AppEntry[],
  query: string | undefined,
): AppEntry | { error: string } {
  if (!query) {
    const front = apps.find((app) => app.frontmost)
    return front ?? { error: 'No frontmost app found. Pass app.' }
  }
  const q = query.trim()
  if (/^\d+$/.test(q)) {
    const byPid = apps.find((app) => app.pid === Number(q))
    if (byPid) return byPid
  }
  const raw = q.toLowerCase()
  const lower = raw.replace(/\.app$/, '')
  const exact =
    apps.find((app) => app.bundleId.toLowerCase() === raw) ??
    apps.find((app) => app.bundleId.toLowerCase() === lower) ??
    apps.find((app) => app.name.toLowerCase() === lower) ??
    apps.find((app) => app.name.toLowerCase() === raw)
  if (exact) return exact
  const partial = apps.filter((app) => app.name.toLowerCase().includes(lower))
  if (partial.length === 1) return partial[0] as AppEntry
  if (partial.length > 1) {
    return {
      error: `"${q}" matches several apps: ${partial.map(describeApp).join(', ')}. Pass the bundle id or pid.`,
    }
  }
  return {
    error: `"${q}" is not running. Use open to launch it (running apps: ${apps.map((app) => app.name).join(', ') || 'none'}).`,
  }
}

function formatApps(apps: readonly AppEntry[]): string {
  if (!apps.length) return 'No regular apps are running.'
  const lines = apps.map((app) => {
    const flags = [
      app.frontmost ? 'frontmost' : '',
      app.hidden ? 'hidden' : '',
      blockedApp(app) ? 'off limits' : '',
    ].filter(Boolean)
    const windows = (app.windows ?? [])
      .map(
        (w) =>
          `[${w.index}] ${JSON.stringify(w.title)}${w.minimized ? ' (minimized)' : ''}`,
      )
      .join(', ')
    return `- ${describeApp(app)}${flags.length ? ` ${flags.join(', ')}` : ''}${windows ? ` — windows: ${windows}` : ' — no windows'}`
  })
  if (apps.some((app) => app.pagesHidden)) lines.push(PAGES_HIDDEN_NOTE)
  return `Running apps (${apps.length}):\n${lines.join('\n')}`
}

function expandPath(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

const defaultExec: NonNullable<MacAppsContext['exec']> = (file, args, signal) =>
  new Promise((done) => {
    execFile(
      file,
      args,
      { signal, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        done({
          ok: !error,
          stdout: String(stdout),
          stderr: String(stderr || error?.message || ''),
        })
      },
    )
  })

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((done) => {
    if (signal?.aborted) return done(false)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      done(true)
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      done(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function rawAppsFrom(value: Record<string, unknown>): AppEntry[] {
  return Array.isArray(value.apps) ? (value.apps as AppEntry[]) : []
}

function refLine(ref: string, target: RefTarget): string {
  const role = target.role.replace(/^AX/, '')
  return `${role}${target.label ? ` ${JSON.stringify(target.label)}` : ''} [${ref}] in ${target.appName || 'the app'}`
}

type ConsentResult =
  | { ok: true; note: string }
  | { ok: false; result: MacAppsToolResult }

/** What every action handler gets from runMacApps. */
interface Kit {
  args: MacAppsInput
  ctx: MacAppsContext
  call: (req: ScriptRequest) => Promise<ScriptOutcome>
  session: MacAppsSession
  listApps: () => Promise<AppEntry[] | MacAppsToolResult>
  targetApp: () => Promise<AppEntry | MacAppsToolResult>
  refTarget: () => RefTarget | MacAppsToolResult
  consent: (
    kind: DestructiveKind | undefined,
    label: string,
    appName: string,
  ) => Promise<ConsentResult>
  staleText: (ref: string, value: Record<string, unknown>) => string
  toScreen: (x: number, y: number) => { x: number; y: number } | null
}

/** Runs one mac_apps action. */
export async function runMacApps(
  args: MacAppsInput,
  ctx: MacAppsContext,
): Promise<MacAppsToolResult> {
  if ((ctx.platform ?? process.platform) !== 'darwin') {
    return fail('mac_apps works only on macOS.')
  }
  const runScript = ctx.run ?? runMacAppsScript
  const run: ScriptRunner = async (req, signal) => {
    // Asked each time: one can open while wait_for watches.
    const hides = await ctx.hidesPrivateWindow?.()
    if (!hides) return await runScript(req, signal)
    const out = await runScript({ ...req, hidePagesOf: ROO_BUNDLE_IDS }, signal)
    return out.ok && out.value.refused === PRIVATE_WINDOW && !out.value.typed
      ? { ok: false, kind: 'other', detail: PRIVATE_WINDOW }
      : out
  }
  const session = ctx.session ?? macAppsSessions.get(ctx.conversationId)
  const call = async (req: ScriptRequest): Promise<ScriptOutcome> =>
    FOREGROUND_MODES.has(req.mode)
      ? onForeground(
          () => run(req, ctx.signal),
          ctx.signal,
          () => ({ ok: false, kind: 'other', detail: FOREGROUND_BUSY }),
          () => ({ ok: false, kind: 'other', detail: 'stopped' }),
        )
      : run(req, ctx.signal)

  const listApps = async (): Promise<AppEntry[] | MacAppsToolResult> => {
    const out = await call({ mode: 'apps' })
    if (!out.ok) return fail(failureText(out))
    return rawAppsFrom(out.value)
  }

  /** Resolves `args.app` (or the frontmost app) and applies the off-limits rule. */
  const targetApp = async (): Promise<AppEntry | MacAppsToolResult> => {
    const apps = await listApps()
    if (!Array.isArray(apps)) return apps
    const picked = pickApp(apps, args.app)
    if ('error' in picked) return fail(picked.error)
    const blocked = blockedApp(picked)
    if (blocked) return fail(blockedAppMessage(blocked))
    return picked
  }

  const refTarget = (): RefTarget | MacAppsToolResult => {
    if (!args.ref) return fail(`${args.action} needs ref (from tree).`)
    const target = session.get(args.ref)
    if (!target) {
      return fail(
        `Unknown ref ${args.ref}. Refs are replaced by every tree call of an app; call tree again.`,
      )
    }
    const blocked = blockedApp({
      bundleId: target.bundleId,
      name: target.appName,
    })
    if (blocked) return fail(blockedAppMessage(blocked))
    return target
  }

  /** Destructive controls need the user's words or their approval. */
  const consent = async (
    kind: DestructiveKind | undefined,
    label: string,
    appName: string,
  ): Promise<
    { ok: true; note: string } | { ok: false; result: MacAppsToolResult }
  > => {
    if (!kind) return { ok: true, note: '' }
    if (userAskedFor(kind, ctx.userRequest())) {
      return { ok: true, note: ' (destructive; the user asked for it)' }
    }
    if (ctx.requestApproval) {
      const approved = await ctx.requestApproval(
        `Allow Roo to use ${JSON.stringify(label)} in ${appName}? It may permanently ${kind === 'empty-trash' ? 'empty the Trash' : kind}.`,
        ctx.signal,
      )
      if (typeof approved === 'object')
        return { ok: false, result: ok(approved.handBack) }
      if (approved)
        return { ok: true, note: ' (destructive; approved by the user)' }
      return {
        ok: false,
        result: fail(
          `The user did not approve ${JSON.stringify(label)}. Nothing was done.`,
        ),
      }
    }
    return { ok: false, result: fail(destructiveRefusal(kind, label)) }
  }

  const staleText = (ref: string, value: Record<string, unknown>) => {
    const now = value.now as RawAxNode | null | undefined
    const seen = now?.role
      ? ` (that position now holds ${now.role.replace(/^AX/, '')} ${JSON.stringify(nodeLabel(now))})`
      : ''
    return `Ref ${ref} is stale: the element moved or changed${seen}. Call tree again. Nothing was done.`
  }

  const toScreen = (x: number, y: number) => {
    if (args.coordinates !== 'screenshot') return { x, y }
    const shot = session.screenshot
    if (!shot) return null
    return {
      x: Math.round(shot.originX + x * shot.scale),
      y: Math.round(shot.originY + y * shot.scale),
    }
  }

  const kit: Kit = {
    args,
    ctx,
    call,
    session,
    listApps,
    targetApp,
    refTarget,
    consent,
    staleText,
    toScreen,
  }
  switch (args.action) {
    case 'apps':
      return await actApps(kit)
    case 'open':
      return await actOpen(kit)
    case 'tree':
      return await actTree(kit)
    case 'press':
    case 'click':
    case 'select':
    case 'set_value':
    case 'scroll':
      return await actOnRef(kit)
    case 'type':
    case 'key':
      return await actKeys(kit)
    case 'menu':
      return await actMenu(kit)
    case 'screenshot':
      return await screenshot(args, ctx, call, session)

    case 'wait_for':
      return await actWaitFor(kit)
  }
}

async function actApps(kit: Kit): Promise<MacAppsToolResult> {
  const { listApps } = kit
  const apps = await listApps()
  if (!Array.isArray(apps)) return apps
  return ok(formatApps(apps))
}

async function actOpen(kit: Kit): Promise<MacAppsToolResult> {
  const { args, ctx, call } = kit
  if (!args.app && !args.target) return fail('open needs app and/or target.')
  let target = args.target?.trim()
  if (target) {
    const refused = refusedOpenTarget(target)
    if (refused) return fail(refused)
    if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) {
      target = expandPath(target)
      if (!isAbsolute(target)) {
        return fail('open: give an absolute or ~ path, or a URL.')
      }
      target = resolve(target)
    }
  }
  const appParts = args.app?.split('.') ?? []
  const looksLikeBundleId =
    !!args.app &&
    appParts.length >= (appParts.at(-1)?.toLowerCase() === 'app' ? 3 : 2) &&
    appParts.every((part) => /^[a-z0-9-]+$/i.test(part))
  let resolved = await call({
    mode: 'resolve_app',
    ...(args.app &&
      (looksLikeBundleId ? { bundleId: args.app } : { name: args.app })),
    ...(target && { target }),
  })
  if (resolved.ok && looksLikeBundleId && args.app && !resolved.value.app) {
    // A display name with a dot ("Foo.Bar") is not necessarily a bundle id.
    resolved = await call({
      mode: 'resolve_app',
      name: args.app,
      ...(target && { target }),
    })
  }
  if (!resolved.ok) return fail(failureText(resolved))
  const app = resolved.value.app as
    | { path: string; bundleId: string; name: string }
    | null
    | undefined
  const handler = resolved.value.handler as
    | { path: string; bundleId: string; name: string }
    | null
    | undefined
  if (args.app && !app)
    return fail(`No app named ${JSON.stringify(args.app)} is installed.`)
  const opener = app ?? handler
  const blocked = opener
    ? blockedApp({ bundleId: opener.bundleId, name: opener.name })
    : blockedApp({ name: args.app })
  if (blocked) return fail(blockedAppMessage(blocked))
  const openArgs = [
    ...(app ? (app.bundleId ? ['-b', app.bundleId] : ['-a', app.path]) : []),
    ...(target ? [target] : []),
  ]
  const exec = ctx.exec ?? defaultExec
  // Launching or activating an app takes the foreground: same lane as input.
  const opened = await onForeground(
    () => exec('/usr/bin/open', openArgs, ctx.signal),
    ctx.signal,
    () => ({ ok: false, stdout: '', stderr: FOREGROUND_BUSY_TEXT }),
    () => ({ ok: false, stdout: '', stderr: 'Stopped by the user.' }),
  )
  if (!opened.ok) {
    return fail(
      `open failed: ${opened.stderr.trim().slice(0, 300) || 'unknown error'}. Nothing was opened.`,
    )
  }
  const who = opener
    ? `${opener.name} (${opener.bundleId || opener.path})`
    : 'its default app'
  return ok(
    target
      ? `Opened ${target} with ${who}. Call tree to see its window.`
      : `Launched or activated ${who}. Call tree to see its window.`,
  )
}

async function actTree(kit: Kit): Promise<MacAppsToolResult> {
  const { args, call, session, targetApp, refTarget, staleText } = kit
  let pid: number
  let under: { root: ElementRoot; path: number[] } | undefined
  if (args.ref) {
    const target = refTarget()
    if ('text' in target) return target
    pid = target.pid
    under = { root: target.root, path: target.path }
  } else {
    const app = await targetApp()
    if ('text' in app) return app
    pid = app.pid
  }
  const maxRefs = args.max_nodes ?? 300
  const out = await call({
    mode: 'tree',
    pid,
    ...(args.window !== undefined && { window: args.window }),
    ...(under && { under }),
    menus: args.menus === true,
    maxNodes: Math.min(6000, maxRefs * 4),
    maxDepth: 40,
    maxMenuNodes: 900,
  })
  if (!out.ok) return fail(failureText(out))
  if (out.value.error === 'stale') {
    return fail(staleText(args.ref ?? '', out.value))
  }
  const listed = Array.isArray(out.value.windows)
    ? (out.value.windows as string[])
    : []
  if (
    args.window !== undefined &&
    !out.value.node &&
    !out.value.root &&
    args.menus !== true &&
    !out.value.menubar &&
    listed.length > 0
  ) {
    const app = out.value.app as { name?: string } | undefined
    return fail(
      `${app?.name || 'The app'} has no window matching ${JSON.stringify(args.window)}. Open windows: ${listed.map((title, i) => `[${i}] ${JSON.stringify(title)}`).join(', ')}. Use one of those titles or a window index. Nothing was listed.`,
    )
  }
  return ok(formatTree(out.value, session, maxRefs))
}

function scrollDelta(args: MacAppsInput): { dx: number; dy: number } {
  const direction = args.direction ?? 'down'
  const amount = args.amount ?? 5
  return {
    dy: direction === 'up' ? amount : direction === 'down' ? -amount : 0,
    dx: direction === 'left' ? amount : direction === 'right' ? -amount : 0,
  }
}

/** Input checks and destructive consent for an action on a ref. */
async function refPrecheck(
  kit: Kit,
  target: RefTarget,
): Promise<ConsentResult> {
  const { args, consent } = kit
  if (args.action === 'set_value') {
    if (args.text === undefined) {
      return { ok: false, result: fail('set_value needs text.') }
    }
    if (isSecureField(target)) {
      return { ok: false, result: fail(SECURE_FIELD_MESSAGE) }
    }
    return { ok: true, note: '' }
  }
  if (args.action === 'scroll') return { ok: true, note: '' }
  const option = args.action === 'select' ? args.option : undefined
  if (
    args.action === 'select' &&
    option === undefined &&
    /PopUp|ComboBox|MenuButton/.test(target.role)
  ) {
    return {
      ok: false,
      result: fail('select on a popup needs option (the item title).'),
    }
  }
  const targetKind = destructiveKind(target.label, target.role)
  const optionKind = option ? destructiveKind(option, 'AXMenuItem') : undefined
  const kind = targetKind ?? optionKind
  return await consent(
    kind,
    targetKind ? target.label : option || target.label,
    target.appName,
  )
}

/** Fields whose value is what someone types, so it may change under a ref. */
const TEXT_ENTRY_ROLES = new Set([
  'AXTextField',
  'AXTextArea',
  'AXComboBox',
  'AXSearchField',
])

function actRequest(args: MacAppsInput, target: RefTarget): ScriptRequest {
  const op = args.action as
    | 'press'
    | 'click'
    | 'select'
    | 'set_value'
    | 'scroll'
  return {
    mode: 'act',
    target: {
      pid: target.pid,
      root: target.root,
      path: target.path,
      role: target.role,
      ...((target.titleIsName || !TEXT_ENTRY_ROLES.has(target.role)) && {
        title: target.label,
      }),
      ...(target.frame && { frame: target.frame }),
    },
    op,
    ...(op === 'set_value' && { value: args.text }),
    ...(op === 'select' && args.option !== undefined && { value: args.option }),
    ...(op === 'click' && {
      button: args.button ?? 'left',
      count: args.clicks ?? 1,
    }),
    ...(op === 'scroll' && scrollDelta(args)),
  }
}

/** The failure text for an act result, or undefined when it succeeded. */
function actFailure(
  kit: Kit,
  ref: string,
  target: RefTarget,
  value: Record<string, unknown>,
): string | undefined {
  const { args, staleText } = kit
  const what = refLine(ref, target)
  if (value.error === 'stale') return staleText(ref, value)
  if (value.refused === 'secure') return SECURE_FIELD_MESSAGE
  if (value.error === 'ax') {
    // -25200 and -25204 do not say whether the app acted on it.
    const unsure = value.code === -25200 || value.code === -25204
    return `Could not ${args.action} ${what}: ${axErrorText(value.code)}. ${unsure ? 'Call tree to check whether it had an effect.' : 'Nothing was done.'}`
  }
  if (value.error === 'no-frame') {
    return `${what} has no on-screen frame to ${args.action}. Nothing was done.`
  }
  if (value.error === 'covered') {
    const at = value.at as { x: number; y: number }
    const app = value.app as AppEntry | null | undefined
    const onTop = value.now
      ? `${app && blockedApp(app) ? app.name : hitDescription(value.now as RawAxNode, app)} is at ${at.x},${at.y} instead`
      : `${at.x},${at.y} is off screen`
    return `Could not ${args.action} ${what}: ${onTop}. The element is scrolled out of view or covered. Nothing was clicked; scroll it into view or move what covers it, then call tree again.`
  }
  if (value.error === 'no-option' || value.error === 'disabled') {
    const options = Array.isArray(value.options)
      ? (value.options as string[])
      : []
    const problem =
      value.error === 'disabled'
        ? `option ${JSON.stringify(args.option)} is disabled`
        : `no option titled ${JSON.stringify(args.option)}`
    return `${what}: ${problem}. Options: ${options.map((o) => JSON.stringify(o)).join(', ') || '(none)'}. The menu was closed; nothing was chosen.`
  }
  if (typeof value.error === 'string') {
    return `mac_apps ${args.action} failed: ${value.error}. Nothing was done.`
  }
  return undefined
}

async function actOnRef(kit: Kit): Promise<MacAppsToolResult> {
  const { args, call, refTarget, consent, toScreen } = kit
  const pointable = args.action === 'click' || args.action === 'scroll'
  if (!args.ref) {
    if (pointable && args.x !== undefined && args.y !== undefined) {
      return await pointAction(args, call, toScreen, consent)
    }
    return fail(
      `${args.action} needs ref (from tree)${pointable ? ' or x and y' : ''}.`,
    )
  }
  const target = refTarget()
  if ('text' in target) return target
  const allowed = await refPrecheck(kit, target)
  if (!allowed.ok) return allowed.result
  const out = await call(actRequest(args, target))
  if (!out.ok) return fail(failureText(out))
  const failure = actFailure(kit, args.ref, target, out.value)
  if (failure) return fail(failure)
  const did = describeAct(args, args.ref, target, out.value)
  noteNewValue(target, out.value)
  return ok(did + allowed.note + unansweredNote(out.value))
}

/** Keeps a ref known only by its value usable after Roo changed that value. */
function noteNewValue(target: RefTarget, value: Record<string, unknown>) {
  if (target.titleIsName) return
  const now =
    value.did === 'set_value'
      ? value.after
      : value.did === 'select-option'
        ? value.option
        : value.label
  // Without a label the script takes any unnamed element of that role.
  if (typeof now === 'string' && now) target.label = now
}

type KeySpec = { code?: number; char?: string; modifiers: string[] }

/** Parses `keys` and applies destructive consent to delete combos. */
async function keySpec(
  kit: Kit,
  appName: string,
): Promise<
  { key: KeySpec; label: string; note: string } | { result: MacAppsToolResult }
> {
  const { args, consent } = kit
  if (!args.keys) return { result: fail('key needs keys, e.g. "cmd+s".') }
  const combo = parseKeyCombo(args.keys)
  if ('error' in combo) return { result: fail(`key: ${combo.error}.`) }
  const allowed = await consent(
    destructiveKeyCombo(combo),
    combo.label,
    appName,
  )
  if (!allowed.ok) return { result: allowed.result }
  return {
    key: {
      modifiers: combo.modifiers,
      ...(combo.code !== undefined
        ? { code: combo.code }
        : { char: combo.char }),
    },
    label: combo.label,
    note: allowed.note,
  }
}

function keysFailure(
  args: MacAppsInput,
  appName: string,
  value: Record<string, unknown>,
): string | undefined {
  const front = value.front as AppEntry | null | undefined
  if (value.refused && typeof value.typed === 'number' && value.typed > 0) {
    return stoppedTypingMessage(
      args.text ?? '',
      value.typed,
      value.refused === 'secure'
        ? 'password-field'
        : { blocked: front ? blockedApp(front) : undefined },
    )
  }
  if (value.refused === 'secure') return SECURE_FIELD_MESSAGE
  if (value.refused === 'blocked-app') {
    const blocked = front ? blockedApp(front) : undefined
    return blocked
      ? `${blockedAppMessage(blocked)} (it is the frontmost app; switch to another app first)`
      : 'Refused: the frontmost app is off limits. Nothing was typed.'
  }
  if (value.error === 'not-frontmost') {
    return `Could not bring ${appName} to the front (frontmost: ${front?.name ?? 'unknown'}). Nothing was typed.`
  }
  if (typeof value.error === 'string') {
    return `mac_apps ${args.action} failed: ${value.error}. Nothing was typed.`
  }
  return undefined
}

function focusedText(value: Record<string, unknown>, appName: string): string {
  const front = value.front as AppEntry | null | undefined
  const focused = value.focused as RawAxNode | null | undefined
  const label = focused && !isSecureNode(focused) ? nodeLabel(focused) : ''
  const into = focused?.role
    ? ` into ${focused.role.replace(/^AX/, '')}${label ? ` ${JSON.stringify(label.slice(0, 80))}` : ''}`
    : ''
  return `${into} of ${front?.name ?? appName}`
}

async function actKeys(kit: Kit): Promise<MacAppsToolResult> {
  const { args, call, targetApp } = kit
  let pid: number | undefined
  let appName = 'the frontmost app'
  if (args.app) {
    const app = await targetApp()
    if ('text' in app) return app
    pid = app.pid
    appName = app.name
  }
  let spec: { key: KeySpec; label: string; note: string } | undefined
  if (args.action === 'type') {
    if (!args.text) return fail('type needs text.')
  } else {
    const parsed = await keySpec(kit, appName)
    if ('result' in parsed) return parsed.result
    spec = parsed
  }
  const out = await call({
    mode: 'keys',
    ...(pid !== undefined && { pid }),
    blocked: BLOCKED_APPS.map((entry) => entry.bundleId),
    ...(spec ? { key: spec.key } : { text: args.text }),
  })
  if (!out.ok) return fail(failureText(out))
  const failure = keysFailure(args, appName, out.value)
  if (failure) return fail(failure)
  const where = focusedText(out.value, appName)
  if (spec) return ok(`Pressed ${spec.label}${where}${spec.note}.`)
  const text = args.text ?? ''
  const shown =
    text.length > 80
      ? `${JSON.stringify(text.slice(0, 80))}…`
      : JSON.stringify(text)
  return ok(`Typed ${shown} (${text.length} characters)${where}.`)
}

async function actMenu(kit: Kit): Promise<MacAppsToolResult> {
  const { args, call, targetApp, consent } = kit
  if (!args.menu_path)
    return fail('menu needs menu_path, e.g. "File > Export…".')
  const path = (
    Array.isArray(args.menu_path)
      ? args.menu_path
      : args.menu_path.split(/\s*>\s*/)
  )
    .map((item) => item.trim())
    .filter(Boolean)
  if (path.length < 2)
    return fail('menu_path needs a menu and an item, e.g. "File > Save".')
  const app = await targetApp()
  if ('text' in app) return app
  const last = path.at(-1) as string
  const allowed = await consent(
    destructiveKind(last, 'AXMenuItem'),
    last,
    app.name,
  )
  if (!allowed.ok) return allowed.result
  const out = await call({ mode: 'menu', pid: app.pid, path })
  if (!out.ok) return fail(failureText(out))
  const value = out.value
  const resolvedPath = Array.isArray(value.resolved)
    ? (value.resolved as string[])
    : []
  if (value.error === 'no-menu-item') {
    const options = Array.isArray(value.options)
      ? (value.options as string[])
      : []
    const at = Number(value.level ?? 0)
    return fail(
      `${app.name} has no menu item ${JSON.stringify(path[at])}${at > 0 ? ` under ${resolvedPath.join(' > ')}` : ' in its menu bar'}. Available: ${options.map((o) => JSON.stringify(o)).join(', ') || '(none)'}. Nothing was chosen.`,
    )
  }
  if (value.error === 'disabled') {
    return fail(
      `${resolvedPath.join(' > ')} is disabled in ${app.name} right now. Nothing was chosen.`,
    )
  }
  if (value.error === 'ax')
    return fail(
      `Could not choose ${path.join(' > ')}: ${axErrorText(value.code)}.`,
    )
  if (typeof value.error === 'string')
    return fail(`mac_apps menu failed: ${value.error}.`)
  return ok(
    `Chose ${resolvedPath.join(' > ')} in ${app.name}${allowed.note}${unansweredNote(value)}.`,
  )
}

/** Longest a single wait_for call watches before handing back to the agent. */
export const WAIT_CHECK_IN_MS = 30_000

async function actWaitFor(kit: Kit): Promise<MacAppsToolResult> {
  const { args, ctx, call, session, targetApp } = kit
  if (!args.title && !args.role)
    return fail('wait_for needs title and/or role.')
  const app = await targetApp()
  if ('text' in app) return app
  const what = [args.role, args.title && JSON.stringify(args.title)]
    .filter(Boolean)
    .join(' ')
  const now = ctx.now ?? Date.now
  const budget = ctx.callBudgetMs
  // Check in with the agent at least every WAIT_CHECK_IN_MS, and sooner when
  // the client's call budget is shorter: something that may never appear must
  // not hold the step (and the native agent, which has no budget) forever.
  const deadline =
    now() +
    (budget !== undefined && Number.isFinite(budget) && budget > 0
      ? Math.min(budget, WAIT_CHECK_IN_MS)
      : WAIT_CHECK_IN_MS)
  for (;;) {
    const out = await call({
      mode: 'find',
      pid: app.pid,
      ...(args.title && { title: args.title }),
      ...(args.role && { role: args.role }),
      maxNodes: 3000,
    })
    if (!out.ok) {
      if (out.kind === 'no-process')
        return fail(`${app.name} quit while waiting for ${what}.`)
      if (ctx.signal?.aborted)
        return fail(`Stopped waiting for ${what} in ${app.name}.`)
      return fail(failureText(out))
    }
    const matches = Array.isArray(out.value.matches)
      ? (out.value.matches as Array<
          RawAxNode & {
            window: {
              index: number
              title: string
              frame?: { x: number; y: number; w: number; h: number }
            }
            path: number[]
          }
        >)
      : []
    if (matches.length) {
      const lines = matches.map((match) => {
        const ref = session.add({
          pid: app.pid,
          appName: app.name,
          bundleId: app.bundleId,
          root: {
            kind: 'window',
            index: match.window.index,
            title: match.window.title,
            ...(match.window.frame && { frame: match.window.frame }),
          },
          path: match.path,
          role: match.role,
          ...(match.subrole && { subrole: match.subrole }),
          label: nodeLabel(match),
          titleIsName: Boolean(match.title || match.description || match.help),
          ...(typeof match.x === 'number' &&
            typeof match.w === 'number' && {
              frame: {
                x: match.x,
                y: match.y ?? 0,
                w: match.w,
                h: match.h ?? 0,
              },
            }),
        })
        return `- ${ref} ${match.role.replace(/^AX/, '')} ${JSON.stringify(nodeLabel(match))} in window ${JSON.stringify(match.window.title)}`
      })
      return ok(`Found ${what} in ${app.name}:\n${lines.join('\n')}`)
    }
    const pollMs = ctx.pollMs ?? 1000
    if (now() + pollMs >= deadline) {
      // A hand-back point, not a give-up: the app is still being watched for.
      return ok(
        `Still waiting for ${what} in ${app.name}; it has not appeared yet. Call mac_apps wait_for again with the same arguments to keep waiting.`,
      )
    }
    if (!(await sleep(pollMs, ctx.signal))) {
      return fail(
        `Stopped waiting for ${what} in ${app.name} (the user stopped the run).`,
      )
    }
  }
}

/** For a press the app received but did not answer in time. */
function unansweredNote(value: Record<string, unknown>): string {
  return value.unanswered === true
    ? ' (the app has not answered yet, often because this opened a dialog; call tree to check before doing it again)'
    : ''
}

function describeAct(
  args: MacAppsInput,
  ref: string,
  target: RefTarget,
  value: Record<string, unknown>,
): string {
  const what = refLine(ref, target)
  const at = value.at as { x: number; y: number } | undefined
  switch (value.did) {
    case 'AXPress':
      return `Pressed ${what} (AXPress)`
    case 'click':
      return args.action === 'press'
        ? `Pressed ${what}: it has no AXPress, so clicked its centre at ${at?.x},${at?.y}`
        : `Clicked ${what} at ${at?.x},${at?.y}${args.clicks && args.clicks > 1 ? ` (${args.clicks} clicks)` : ''}${args.button === 'right' ? ' (right button)' : ''}${value.frontmost === false ? ` (${target.appName} did not come to the front; check that it worked)` : ''}`
    case 'set_value': {
      const after = typeof value.after === 'string' ? value.after : null
      return `Set ${what} to ${JSON.stringify((args.text ?? '').slice(0, 80))}${after !== null && after !== args.text ? ` (the field now reads ${JSON.stringify(after.slice(0, 80))})` : ''}`
    }
    case 'select-row':
      return `Selected row ${what}`
    case 'select-option':
      return `Chose ${JSON.stringify(value.option)} in ${what}`
    case 'select':
      return `Selected ${what}`
    case 'scroll':
      return `Scrolled ${args.direction ?? 'down'} ${args.amount ?? 5} lines at ${what} (${at?.x},${at?.y})`
    default:
      return `Did ${String(value.did)} on ${what}`
  }
}

/** Formats a tree result and replaces the app's refs. */
export function formatTree(
  value: Record<string, unknown>,
  session: MacAppsSession,
  maxRefs: number,
): string {
  const app = value.app as { pid: number; name: string; bundleId: string }
  const windows = Array.isArray(value.windows)
    ? (value.windows as string[])
    : []
  const root = value.root as ElementRoot | undefined
  const node = value.node as RawAxNode | undefined
  const menubar = value.menubar as RawAxNode | undefined
  session.resetApp(app.pid)
  const assign = (rootRef: ElementRoot) => (raw: RawAxNode, path: number[]) =>
    session.add({
      pid: app.pid,
      appName: app.name,
      bundleId: app.bundleId,
      root: rootRef,
      path,
      role: raw.role,
      ...(raw.subrole && { subrole: raw.subrole }),
      label: nodeLabel(raw),
      titleIsName: Boolean(raw.title || raw.description || raw.help),
      ...(typeof raw.x === 'number' &&
        typeof raw.w === 'number' && {
          frame: { x: raw.x, y: raw.y ?? 0, w: raw.w, h: raw.h ?? 0 },
        }),
    })
  const parts: string[] = []
  const windowList = windows.length
    ? `windows: ${windows.map((title, i) => `[${i}] ${JSON.stringify(title)}`).join(', ')}`
    : 'no windows'
  parts.push(`${describeApp(app)} — ${windowList}`)
  if (node && root) {
    const compact = compactTree(node, { maxRefs, assign: assign(root) })
    const scope =
      root.kind === 'window'
        ? `window [${root.index}] ${JSON.stringify(root.title ?? '')}`
        : 'menu bar'
    parts.push(`Elements of ${scope}:`, ...compact.lines)
    if (compact.omitted > 0 || value.truncated === true) {
      parts.push(
        `(Truncated${compact.omitted ? `: ${compact.omitted} more elements not listed` : ''}. Call tree with ref=<a container ref> for one part, or raise max_nodes.)`,
      )
    }
  } else if (value.pagesHidden === true && windows.length === 0) {
    parts.push(PAGES_HIDDEN_NOTE)
  } else if (!menubar) {
    parts.push(
      windows.length > 0
        ? `${app.name} has no window matching the request. Its windows: ${windows.map((title, i) => `[${i}] ${JSON.stringify(title)}`).join(', ')}.`
        : `${app.name} has no open window. Use menus=true to see its menus, or open/key (e.g. cmd+n) to make one.`,
    )
  }
  if (menubar) {
    const compact = compactTree(menubar, {
      maxRefs: 500,
      assign: assign({ kind: 'menubar' }),
    })
    parts.push(
      'Menu bar (press a menu item ref, or use menu with a path):',
      ...compact.lines,
    )
    if (compact.omitted > 0 || value.menusTruncated === true) {
      parts.push('(Menu bar truncated; use menu with a path for deeper items.)')
    }
  }
  parts.push(`Refs are valid until the next tree of ${app.name}.`)
  return parts.join('\n')
}

function hitDescription(
  element: RawAxNode | null | undefined,
  app: AppEntry | null | undefined,
): string {
  if (!element?.role) {
    return `an element accessibility cannot identify${app ? ` in ${app.name}` : ''}`
  }
  const label = nodeLabel(element)
  return `${element.role.replace(/^AX/, '')}${label ? ` ${JSON.stringify(label.slice(0, 80))}` : ''} in ${app?.name ?? 'an unknown app'}`
}

/** click / scroll at x,y: hit-test first so off-limits apps and destructive controls are refused. */
async function pointAction(
  args: MacAppsInput,
  call: Kit['call'],
  toScreen: Kit['toScreen'],
  consent: Kit['consent'],
): Promise<MacAppsToolResult> {
  const point = toScreen(args.x as number, args.y as number)
  if (!point) {
    return fail(
      'coordinates="screenshot" needs a mac_apps screenshot first. Nothing was done.',
    )
  }
  const hit = await call({ mode: 'hit', x: point.x, y: point.y })
  if (!hit.ok) return fail(failureText(hit))
  const element = hit.value.hit as RawAxNode | null | undefined
  const app = hit.value.app as AppEntry | null | undefined
  const blocked = app ? blockedApp(app) : undefined
  if (blocked) return fail(blockedAppMessage(blocked))
  const onWhat = hitDescription(element, app)
  if (args.action === 'scroll') {
    const out = await call({
      mode: 'scroll_at',
      x: point.x,
      y: point.y,
      ...scrollDelta(args),
    })
    if (!out.ok) return fail(failureText(out))
    return ok(
      `Scrolled ${args.direction ?? 'down'} ${args.amount ?? 5} lines at screen point ${point.x},${point.y} over ${onWhat}.`,
    )
  }
  const label = element ? nodeLabel(element) : ''
  const allowed = await consent(
    element ? destructiveKind(label, element.role) : undefined,
    label,
    app?.name ?? 'this app',
  )
  if (!allowed.ok) return allowed.result
  const expect =
    element && app
      ? { expect: { pid: app.pid, role: element.role, title: label } }
      : {}
  const out = await call({
    mode: 'click_at',
    x: point.x,
    y: point.y,
    button: args.button ?? 'left',
    count: args.clicks ?? 1,
    ...expect,
  })
  if (!out.ok) return fail(failureText(out))
  if (out.value.error === 'stale') {
    return fail(
      'The element under that point changed before the click. Nothing was clicked; look again.',
    )
  }
  const pixel =
    args.coordinates === 'screenshot'
      ? ` (screenshot pixel ${args.x},${args.y})`
      : ''
  return ok(
    `Clicked at screen point ${point.x},${point.y}${pixel} on ${onWhat}${allowed.note}.`,
  )
}

/** Reads width/height from a PNG header. */
export function pngSize(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

const MAX_SHOT_EDGE = 1600
const MAX_OCR_LINES = 150

interface ShotTarget {
  windowId?: number
  bounds: { x: number; y: number; w: number; h: number }
  subject: string
}

/** The window (or main display) to capture, with its screen bounds in points. */
async function screenshotTarget(
  args: MacAppsInput,
  call: Kit['call'],
  screen: { w: number; h: number } | undefined,
  hidesPrivateWindow: boolean,
): Promise<ShotTarget | MacAppsToolResult> {
  if (args.whole_screen) {
    if (hidesPrivateWindow) {
      const pages = await call({ mode: 'pages_on_screen' })
      if (!pages.ok) return fail(failureText(pages))
      if (pages.value.onScreen) {
        return fail(
          'A private window of Roo is open, so the whole screen is not captured. Capture the window you need instead (app, window). Nothing was captured.',
        )
      }
    }
    return {
      bounds: { x: 0, y: 0, w: screen?.w ?? 0, h: screen?.h ?? 0 },
      subject: 'the main display',
    }
  }
  const apps = await call({ mode: 'apps' })
  if (!apps.ok) return fail(failureText(apps))
  const picked = pickApp(rawAppsFrom(apps.value), args.app)
  if ('error' in picked) return fail(picked.error)
  const blocked = blockedApp(picked)
  if (blocked) return fail(blockedAppMessage(blocked))
  const out = await call({
    mode: 'window_id',
    pid: picked.pid,
    ...(args.window !== undefined && { window: args.window }),
  })
  if (!out.ok) return fail(failureText(out))
  if (out.value.error === 'no-window') {
    return fail(`${picked.name} has no such window. Nothing was captured.`)
  }
  if (out.value.error) {
    return fail(
      `Could not find ${picked.name}'s window on screen (is it minimized or on another Space?). Use whole_screen=true. Nothing was captured.`,
    )
  }
  const win = out.value.window as { title: string }
  return {
    windowId: Number(out.value.id),
    bounds: out.value.bounds as ShotTarget['bounds'],
    subject: `window ${JSON.stringify(win.title)} of ${picked.name}`,
  }
}

/** OCR lines (normalized, top-left origin) as text with screen-point click centres. */
export function formatOcrLines(
  lines: ReadonlyArray<{
    text: string
    x: number
    y: number
    width: number
    height: number
  }>,
  bounds: ShotTarget['bounds'],
): string {
  if (!lines.length) return 'OCR found no text.'
  const shown = lines.slice(0, MAX_OCR_LINES).map((line) => {
    const cx = Math.round(bounds.x + (line.x + line.width / 2) * bounds.w)
    const cy = Math.round(bounds.y + (line.y + line.height / 2) * bounds.h)
    return `- ${JSON.stringify(line.text)} @ ${cx},${cy}`
  })
  const more = lines.length > MAX_OCR_LINES ? '\n(more text omitted)' : ''
  return `Text (OCR; click points are screen points, use coordinates="screen"):\n${shown.join('\n')}${more}`
}

async function ocrText(
  png: string,
  bounds: ShotTarget['bounds'],
  signal?: AbortSignal,
): Promise<string> {
  try {
    const result = await ocrImageFile(png, { signal })
    return formatOcrLines(result.pages[0]?.lines ?? [], bounds)
  } catch (error) {
    return `OCR failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

async function screenshot(
  args: MacAppsInput,
  ctx: MacAppsContext,
  call: Kit['call'],
  session: MacAppsSession,
): Promise<MacAppsToolResult> {
  const check = await call({ mode: 'check' })
  if (!check.ok) return fail(failureText(check))
  if (check.value.screenCapture === false) return fail(SCREEN_RECORDING_STEPS)
  const shot = await screenshotTarget(
    args,
    call,
    check.value.screen as { w: number; h: number } | undefined,
    (await ctx.hidesPrivateWindow?.()) === true,
  )
  if ('text' in shot) return shot

  const exec = ctx.exec ?? defaultExec
  const dir = join(await getToolOutputFolder(), 'mac-apps')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const stamp = `${Date.now()}`
  const png = join(dir, `screenshot-${stamp}.png`)
  const jpg = join(dir, `screenshot-${stamp}.jpg`)
  const which =
    shot.windowId !== undefined ? ['-o', `-l${shot.windowId}`] : ['-m']
  const captured = await exec(
    '/usr/sbin/screencapture',
    ['-x', '-t', 'png', ...which, png],
    ctx.signal,
  )
  if (!captured.ok) {
    return fail(
      `screencapture failed: ${captured.stderr.trim().slice(0, 300) || 'unknown error'}. Check that the window is still open and on screen, or use whole_screen=true. Nothing was captured.`,
    )
  }
  try {
    const original = pngSize(await readFile(png))
    if (!original) {
      return fail('screencapture wrote no image. Nothing was captured.')
    }
    // sips -Z also enlarges, and then the reported size would be wrong.
    const longEdge = Math.max(original.width, original.height)
    const shrink = longEdge > MAX_SHOT_EDGE
    const resized = await exec(
      '/usr/bin/sips',
      [
        '-s',
        'format',
        'jpeg',
        '-s',
        'formatOptions',
        '80',
        ...(shrink ? ['-Z', String(MAX_SHOT_EDGE)] : []),
        png,
        '--out',
        jpg,
      ],
      ctx.signal,
    )
    if (!resized.ok) {
      return fail(
        `Could not convert the screenshot: ${resized.stderr.trim().slice(0, 200)}`,
      )
    }
    await chmod(jpg, 0o600)
    const factor = shrink ? MAX_SHOT_EDGE / longEdge : 1
    const width = Math.round(original.width * factor)
    const height = Math.round(original.height * factor)
    const bounds = shot.bounds.w
      ? shot.bounds
      : { ...shot.bounds, w: original.width, h: original.height }
    const scale = bounds.w / width
    session.screenshot = {
      originX: bounds.x,
      originY: bounds.y,
      scale,
      width,
      height,
    }
    const lines = [
      `Captured ${shot.subject}: ${width}x${height} px image (saved to ${jpg}). It covers screen points ${bounds.x},${bounds.y} to ${bounds.x + bounds.w},${bounds.y + bounds.h}; 1 px = ${scale.toFixed(3)} pt.`,
      'To click something in it: click with x,y in image pixels and coordinates="screenshot".',
    ]
    if (args.ocr) lines.push(await ocrText(png, bounds, ctx.signal))
    const data = (await readFile(jpg)).toString('base64')
    return {
      text: lines.join('\n'),
      images: [{ data, mimeType: 'image/jpeg' }],
    }
  } finally {
    await rm(png, { force: true })
  }
}
