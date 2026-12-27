import { ensureInputFocus } from '@roo/browser-core/core/input/focus'
import {
  editingCommand,
  getCharText,
  getKeyInfo,
  normalizeKey,
  pressCombo,
  typeText,
} from '@roo/browser-core/core/input/keyboard'
import {
  BUTTON_MASK,
  dispatchClick,
  dispatchDrag,
  dispatchHover,
  dispatchScroll,
  type MouseButton,
} from '@roo/browser-core/core/input/mouse'
import { chromeClip, pageZoom } from '@roo/browser-core/core/page-clip'
import {
  captureInTime,
  runExclusiveScreenshotCapture,
} from '@roo/browser-core/core/screenshot-queue'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { readImageDimensions } from '../documents/image'
import {
  defineTool,
  errorResult,
  type ToolResult,
  textResult,
} from './framework'

/**
 * `computer`: screenshot-and-coordinates control of one page, the action set
 * computer-use models are trained on (Anthropic's computer tool, OpenAI's
 * computer tool). The provider adapters (apps/server/src/agent/computer-use.ts)
 * translate their actions into calls of this tool, so the page-ownership and
 * challenge guards of every browser tool apply here too.
 *
 * Coordinates are always in the pixel space of the latest `computer`
 * screenshot of that page. Screenshots are scaled down so the long edge is at
 * most SCREENSHOT_LIMITS.MAX_EDGE and the area at most MAX_PIXELS (what these
 * models are trained on); a coordinate is divided by that scale to get the
 * CSS pixel Input.dispatchMouseEvent expects.
 */

export const SCREENSHOT_LIMITS = {
  MAX_EDGE: 1280,
  MAX_PIXELS: 1_150_000,
  /** A zoomed region is enlarged at most this much. */
  MAX_ZOOM: 4,
  /** hold_key and wait: at most this many seconds per call. */
  MAX_WAIT_S: 30,
} as const

export interface ViewportSize {
  width: number
  height: number
}

/** Uniform scale from CSS pixels to screenshot pixels for a viewport. */
export function screenshotScale(viewport: ViewportSize): number {
  const { width, height } = viewport
  if (width <= 0 || height <= 0) return 1
  return Math.min(
    1,
    SCREENSHOT_LIMITS.MAX_EDGE / Math.max(width, height),
    Math.sqrt(SCREENSHOT_LIMITS.MAX_PIXELS / (width * height)),
  )
}

/** Screenshot pixel -> viewport CSS pixel. */
export function toViewport(
  point: readonly number[],
  scale: number,
): { x: number; y: number } {
  return { x: (point[0] ?? 0) / scale, y: (point[1] ?? 0) / scale }
}

const KEY_TOKENS: Record<string, string> = {
  ctrl: 'Control',
  control: 'Control',
  cmd: 'Meta',
  command: 'Meta',
  meta: 'Meta',
  super: 'Meta',
  win: 'Meta',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  return: 'Enter',
  enter: 'Enter',
  esc: 'Escape',
  escape: 'Escape',
  backspace: 'Backspace',
  back_space: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  tab: 'Tab',
  space: 'Space',
  plus: '+',
  minus: '-',
  page_up: 'PageUp',
  pageup: 'PageUp',
  prior: 'PageUp',
  page_down: 'PageDown',
  pagedown: 'PageDown',
  next: 'PageDown',
  home: 'Home',
  end: 'End',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  insert: 'Insert',
}

function splitKeyString(keys: string): string[] {
  const trimmed = keys.trim()
  if (!trimmed) return []
  if (trimmed.endsWith('+')) {
    const head = trimmed.slice(0, -1)
    const parts = head
      .split('+')
      .map((token) => token.trim())
      .filter(Boolean)
    return [...parts, '+']
  }
  return trimmed
    .split('+')
    .map((token) => token.trim())
    .filter(Boolean)
}

function keyTokens(keys: string | readonly string[]): string[] {
  const raw =
    typeof keys === 'string'
      ? splitKeyString(keys)
      : keys.map((token) => token.trim()).filter(Boolean)
  return raw.map((token) => {
    const mapped = KEY_TOKENS[token.toLowerCase()]
    if (mapped) return mapped
    if (/^f\d{1,2}$/i.test(token)) return token.toUpperCase()
    return token.length === 1 ? token.toLowerCase() : normalizeKey(token)
  })
}

/**
 * xdotool-style ("ctrl+shift+t", "Return", "Page_Down") or OpenAI-style
 * (["CTRL", "A"]) keys -> the "Control+Shift+t" combo pressCombo takes.
 */
export function toKeyCombo(keys: string | readonly string[]): string {
  return keyTokens(keys).join('+')
}

interface PageState {
  scale: number
  cursor: { x: number; y: number }
  /** Size of the latest screenshot, in its own pixels. */
  width?: number
  height?: number
  /** The button `mouse_down` pressed and `mouse_up` has not released yet. */
  held?: MouseButton
}

const pageStates = new WeakMap<object, Map<number, PageState>>()

function stateFor(browser: BrowserSession, page: number): PageState {
  const key = (browser as { protocol?: object }).protocol ?? browser
  let pages = pageStates.get(key)
  if (!pages) {
    pages = new Map()
    pageStates.set(key, pages)
  }
  let state = pages.get(page)
  if (!state) {
    state = { scale: 1, cursor: { x: 0, y: 0 } }
    pages.set(page, state)
  }
  return state
}

async function viewportOf(session: ProtocolApi) {
  const metrics = await session.Page.getLayoutMetrics()
  const view = metrics.cssVisualViewport
  // devicePixelRatio is the density of the picture actually captured, which
  // can differ from the screen's when a tab is emulated (a 1x device on a
  // Retina display). Fall back to the viewport metrics when it is unavailable.
  let ratio = metrics.visualViewport.clientWidth / view.clientWidth || 1
  try {
    const evaluated = await session.Runtime.evaluate({
      expression: 'devicePixelRatio',
      returnByValue: true,
    })
    const value = evaluated.result?.value
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      ratio = value
    }
  } catch {
    // Keep the viewport ratio.
  }
  return {
    width: view.clientWidth,
    height: view.clientHeight,
    pageX: view.pageX,
    pageY: view.pageY,
    zoom: pageZoom(metrics),
    // Picture pixels per page pixel: the display's (or emulated device's)
    // scale times the page's zoom.
    ratio,
  }
}

/**
 * A screenshot drops a pinch zoom after it was taken; reset it before
 * measuring the viewport, so the picture shows the page the click
 * coordinates then match.
 */
async function resetPinchZoom(session: ProtocolApi): Promise<void> {
  const metrics = await session.Page.getLayoutMetrics().catch(() => undefined)
  const scale = metrics?.cssVisualViewport?.scale
  if (typeof scale !== 'number' || Math.abs(scale - 1) <= 0.001) return
  const emulation = (session as Partial<ProtocolApi>).Emulation
  if (typeof emulation?.resetPageScaleFactor !== 'function') return
  await emulation.resetPageScaleFactor().catch(() => {})
}

/** Measured in the capture queue: a running capture changes the tab's size. */
function measureForCapture(session: ProtocolApi) {
  return runExclusiveScreenshotCapture(session, async () => {
    await resetPinchZoom(session)
    return viewportOf(session)
  })
}

async function capture(
  session: ProtocolApi,
  clip: { x: number; y: number; width: number; height: number },
  /** Picture pixels per page pixel. */
  scale: number,
  { ratio, zoom }: { ratio: number; zoom: number },
): Promise<string> {
  const { data } = await runExclusiveScreenshotCapture(session, () =>
    captureInTime(session, {
      format: 'png',
      clip: chromeClip({ ...clip, zoom, scale: scale / ratio }),
      captureBeyondViewport: false,
    }),
  )
  return data
}

function imageResult(
  data: string,
  text: string,
  structured: unknown,
): ToolResult {
  return {
    content: [
      { type: 'text', text },
      { type: 'image', data, mimeType: 'image/png' },
    ],
    structuredContent: structured,
  }
}

const point = z.array(z.number()).length(2)

export const computerInput = z
  .object({
    page: z.number().int().describe('Page id from `tabs`.'),
    action: z.enum([
      'screenshot',
      'zoom',
      'click',
      'mouse_move',
      'mouse_down',
      'mouse_up',
      'drag',
      'scroll',
      'type',
      'key',
      'hold_key',
      'wait',
      'cursor_position',
    ]),
    coordinate: point.optional().describe('[x, y] in screenshot pixels.'),
    button: z.enum(['left', 'right', 'middle']).optional(),
    clicks: z
      .number()
      .int()
      .min(1)
      .max(3)
      .optional()
      .describe('click: 2 = double, 3 = triple.'),
    path: z
      .array(point)
      .min(2)
      .max(50)
      .optional()
      .describe('drag: points from start to end.'),
    deltaX: z
      .number()
      .optional()
      .describe('scroll: screenshot pixels right (negative: left).'),
    deltaY: z
      .number()
      .optional()
      .describe('scroll: screenshot pixels down (negative: up).'),
    text: z.string().max(10_000).optional(),
    keys: z
      .union([z.string().max(100), z.array(z.string().max(30)).max(8)])
      .optional()
      .describe(
        'key/hold_key: "ctrl+a", "Return" or ["CTRL", "A"]; also modifiers held during click/scroll/drag.',
      ),
    region: z
      .array(z.number())
      .length(4)
      .optional()
      .describe('zoom: [x0, y0, x1, y1] in screenshot pixels.'),
    duration: z
      .number()
      .min(0)
      .max(SCREENSHOT_LIMITS.MAX_WAIT_S)
      .optional()
      .describe('wait/hold_key: seconds.'),
  })
  .strict()

export type ComputerArgs = z.infer<typeof computerInput>

const MODIFIER_BITS: Record<string, number> = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
}

function modifierMask(keys: ComputerArgs['keys']): number {
  if (!keys) return 0
  return keyTokens(keys).reduce(
    (mask, key) => mask | (MODIFIER_BITS[key] ?? 0),
    0,
  )
}

async function withModifiers<T>(
  session: ProtocolApi,
  keys: ComputerArgs['keys'],
  run: () => Promise<T>,
): Promise<T> {
  const mods = keys ? keyTokens(keys).filter((key) => key in MODIFIER_BITS) : []
  for (const key of mods) {
    const info = getKeyInfo(key)
    await session.Input.dispatchKeyEvent({
      type: 'keyDown',
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
    })
  }
  try {
    return await run()
  } finally {
    for (const key of mods.reverse()) {
      const info = getKeyInfo(key)
      await session.Input.dispatchKeyEvent({
        type: 'keyUp',
        key,
        code: info.code,
        windowsVirtualKeyCode: info.keyCode,
      }).catch(() => {})
    }
  }
}

async function holdKeys(
  session: ProtocolApi,
  keys: NonNullable<ComputerArgs['keys']>,
  seconds: number,
  signal?: AbortSignal,
): Promise<void> {
  const pressed = keyTokens(keys)
  if (pressed.length === 0) return
  const mask = modifierMask(keys)
  await ensureInputFocus(session)
  const down: string[] = []
  try {
    for (const [index, key] of pressed.entries()) {
      const info = getKeyInfo(key)
      const modifier = key in MODIFIER_BITS
      const last = index === pressed.length - 1
      const keyModifiers = modifier
        ? 0
        : info.shift && mask === 0
          ? MODIFIER_BITS.Shift
          : mask
      const char = getCharText(key)
      const text =
        last &&
        !modifier &&
        char &&
        !(
          mask &
          (MODIFIER_BITS.Control | MODIFIER_BITS.Alt | MODIFIER_BITS.Meta)
        )
          ? char
          : ''
      const command =
        last && !modifier ? editingCommand(keyModifiers, key) : undefined
      await session.Input.dispatchKeyEvent({
        type: 'keyDown',
        key,
        code: info.code,
        windowsVirtualKeyCode: info.keyCode,
        ...(keyModifiers ? { modifiers: keyModifiers } : {}),
        ...(text ? { text } : {}),
        ...(command ? { commands: [command] } : {}),
      })
      down.push(key)
    }
    await sleep(seconds * 1000, signal)
  } finally {
    for (const key of down.reverse()) {
      const info = getKeyInfo(key)
      const modifier = key in MODIFIER_BITS
      const keyModifiers = modifier
        ? 0
        : info.shift && mask === 0
          ? MODIFIER_BITS.Shift
          : mask
      await session.Input.dispatchKeyEvent({
        type: 'keyUp',
        key,
        code: info.code,
        windowsVirtualKeyCode: info.keyCode,
        ...(keyModifiers ? { modifiers: keyModifiers } : {}),
      }).catch(() => {})
    }
  }
}

function outsideScreenshot(
  state: PageState,
  action: string,
  points: readonly (readonly number[])[],
): ToolResult | undefined {
  const { width, height } = state
  if (width === undefined || height === undefined) return undefined
  const outside = points.find(([x = 0, y = 0]) => {
    return x < 0 || y < 0 || x >= width || y >= height
  })
  if (!outside) return undefined
  return errorResult(
    `computer ${action}: coordinate [${outside.join(', ')}] is outside the last screenshot (${width}x${height}); scroll it into view or take a new screenshot first.`,
  )
}

async function screenshot(
  session: ProtocolApi,
  state: PageState,
  page: number,
): Promise<ToolResult> {
  const view = await measureForCapture(session)
  const scale = screenshotScale(view)
  const data = await capture(
    session,
    { x: view.pageX, y: view.pageY, width: view.width, height: view.height },
    scale,
    view,
  )
  const { width, height } = readImageDimensions(
    Buffer.from(data, 'base64'),
  ) ?? {
    width: Math.round(view.width * scale),
    height: Math.round(view.height * scale),
  }
  // From the image itself, so coordinates always match what the model sees.
  state.scale = width / view.width || 1
  state.width = width
  state.height = height
  return imageResult(
    data,
    `Screenshot of page ${page}, ${width}x${height}. Coordinates are in this image's pixels.`,
    { page, width, height, scale: state.scale },
  )
}

async function zoom(
  session: ProtocolApi,
  state: PageState,
  args: ComputerArgs,
): Promise<ToolResult> {
  if (!args.region)
    return errorResult('computer zoom: region [x0, y0, x1, y1] is required.')
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = args.region
  if (state.width !== undefined && state.height !== undefined) {
    const left = Math.min(x0, x1)
    const top = Math.min(y0, y1)
    const right = Math.max(x0, x1)
    const bottom = Math.max(y0, y1)
    if (left < 0 || top < 0 || right > state.width || bottom > state.height) {
      return errorResult(
        `computer zoom: region [${args.region.join(', ')}] is outside the last screenshot (${state.width}x${state.height}); take a new screenshot first.`,
      )
    }
  }
  const from = toViewport([Math.min(x0, x1), Math.min(y0, y1)], state.scale)
  const to = toViewport([Math.max(x0, x1), Math.max(y0, y1)], state.scale)
  const width = to.x - from.x
  const height = to.y - from.y
  if (width < 1 || height < 1)
    return errorResult('computer zoom: the region is empty.')
  const view = await measureForCapture(session)
  const scale = Math.min(
    SCREENSHOT_LIMITS.MAX_ZOOM,
    SCREENSHOT_LIMITS.MAX_EDGE / Math.max(width, height),
  )
  const data = await capture(
    session,
    { x: view.pageX + from.x, y: view.pageY + from.y, width, height },
    scale,
    view,
  )
  // Zooming does not change the coordinate space: keep using the full screenshot's pixels.
  return imageResult(
    data,
    `Zoomed view of [${args.region.join(', ')}]. Keep using full-screenshot coordinates for actions.`,
    { page: args.page, region: args.region },
  )
}

async function mouseAction(
  session: ProtocolApi,
  state: PageState,
  args: ComputerArgs,
): Promise<string> {
  const target = args.coordinate
    ? toViewport(args.coordinate, state.scale)
    : state.cursor
  const modifiers = modifierMask(args.keys)
  const button: MouseButton = args.button ?? 'left'
  switch (args.action) {
    case 'click':
      await withModifiers(session, args.keys, () =>
        dispatchClick(
          session,
          target.x,
          target.y,
          button,
          args.clicks ?? 1,
          modifiers,
        ),
      )
      break
    case 'mouse_move':
      await dispatchHover(session, target.x, target.y, state.held)
      break
    case 'mouse_down':
    case 'mouse_up':
      await ensureInputFocus(session)
      await session.Input.dispatchMouseEvent({
        type: args.action === 'mouse_down' ? 'mousePressed' : 'mouseReleased',
        x: target.x,
        y: target.y,
        button,
        buttons: args.action === 'mouse_down' ? BUTTON_MASK[button] : 0,
        clickCount: 1,
        modifiers,
      })
      state.held = args.action === 'mouse_down' ? button : undefined
      break
    case 'scroll':
      await withModifiers(session, args.keys, () =>
        dispatchScroll(
          session,
          target.x,
          target.y,
          (args.deltaX ?? 0) / state.scale,
          (args.deltaY ?? 0) / state.scale,
          modifiers,
        ),
      )
      break
  }
  state.cursor = target
  return `${args.action} at [${Math.round(target.x * state.scale)}, ${Math.round(target.y * state.scale)}]`
}

async function runAction(
  browser: BrowserSession,
  args: ComputerArgs,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const { session } = await browser.pages.getSession(args.page)
  const state = stateFor(browser, args.page)
  switch (args.action) {
    case 'screenshot':
      return await screenshot(session, state, args.page)
    case 'zoom':
      return await zoom(session, state, args)
    case 'cursor_position': {
      const [x, y] = [
        Math.round(state.cursor.x * state.scale),
        Math.round(state.cursor.y * state.scale),
      ]
      return textResult(`Cursor at [${x}, ${y}].`, {
        page: args.page,
        coordinate: [x, y],
      })
    }
    case 'drag': {
      const path = args.path ?? (args.coordinate ? [args.coordinate] : [])
      if (path.length < 2)
        return errorResult(
          'computer drag: path needs a start and an end point.',
        )
      const outside = outsideScreenshot(state, 'drag', path)
      if (outside) return outside
      const points = path.map((p) => toViewport(p, state.scale))
      const first = points[0]
      const last = points.at(-1)
      if (!first || !last) return errorResult('computer drag: empty path.')
      await withModifiers(session, args.keys, () =>
        dispatchDrag(
          session,
          first,
          last,
          points.slice(1, -1),
          modifierMask(args.keys),
        ),
      )
      state.cursor = last
      return textResult(
        `Dragged from [${path[0]?.join(', ')}] to [${path.at(-1)?.join(', ')}].`,
      )
    }
    case 'type':
      if (args.text === undefined)
        return errorResult('computer type: text is required.')
      await typeText(session, args.text)
      return textResult(`Typed ${args.text.length} characters.`)
    case 'key':
      if (!args.keys) return errorResult('computer key: keys is required.')
      await pressCombo(session, toKeyCombo(args.keys))
      return textResult(`Pressed ${toKeyCombo(args.keys)}.`)
    case 'hold_key': {
      if (!args.keys) return errorResult('computer hold_key: keys is required.')
      await holdKeys(session, args.keys, args.duration ?? 1, signal)
      return textResult(
        `Held ${toKeyCombo(args.keys)} for ${args.duration ?? 1} s.`,
      )
    }
    case 'wait':
      await sleep((args.duration ?? 1) * 1000, signal)
      return textResult(`Waited ${args.duration ?? 1} s.`)
    default: {
      if (args.coordinate) {
        const outside = outsideScreenshot(state, args.action, [args.coordinate])
        if (outside) return outside
      }
      return textResult(`${await mouseAction(session, state, args)}.`)
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

export const computer = defineTool({
  name: 'computer',
  description:
    'Control a page by screenshot coordinates, for canvas apps, maps, games and widgets the snapshot cannot reach. `screenshot` first: later coordinates are in that image\'s pixels. Actions: click (button, clicks 1-3), mouse_move, mouse_down/up, drag (path), scroll (deltaX/deltaY), type (text), key ("ctrl+a", "Return"), hold_key, wait, zoom (region), cursor_position. Prefer snapshot refs with `act` when the element is in the snapshot.',
  input: computerInput,
  annotations: { title: 'Computer use (coordinates)', destructiveHint: true },
  handler: async (args, ctx) => await runAction(ctx.session, args, ctx.signal),
})
