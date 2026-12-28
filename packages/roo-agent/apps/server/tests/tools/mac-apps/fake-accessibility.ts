/**
 * Runs the shipped JXA source of `mac_apps` against made-up apps and windows.
 * No macOS call is made: every ObjC function the script uses is a stand-in,
 * and what it would have done to the screen ends up in `log`.
 */

import { MAC_APPS_SCRIPT } from '../../../src/tools/mac-apps/script'

type Frame = [x: number, y: number, w: number, h: number]

export interface FakeElement {
  role: string
  title: string
  frame: Frame
  children: FakeElement[]
  /** What AXPress returns; -25206 is "action unsupported". */
  press: number
  /** What the app does when it is pressed. */
  onPress?: () => void
  parent?: FakeElement
  pid?: number
  subrole?: string
  value?: string
}

export function element(
  role: string,
  title: string,
  frame: Frame,
  children: FakeElement[] = [],
  press = 0,
): FakeElement {
  const made: FakeElement = { role, title, frame, children, press }
  for (const child of children) child.parent = made
  return made
}

export interface FakeApp {
  pid: number
  name: string
  /** Defaults to `test.<name>`. */
  bundleId?: string
  /** Front window first. */
  windows: FakeElement[]
  menubar?: FakeElement
  /** False: macOS refuses to bring it to the front. */
  canFront?: boolean
  /** The element with keyboard focus (AXFocusedUIElement). */
  focused?: FakeElement
  /** Where Tab moves the focus when System Events types one. */
  tabMovesFocusTo?: FakeElement
  /** The app a new line brings to the front (a launcher opening it). */
  newLineOpens?: number
}

type Value = { value: unknown }
type AxRef = Record<number, unknown>

const array = (items: unknown[]) => ({
  count: items.length,
  objectAtIndex: (i: number) => items[i],
})

function contains([x, y, w, h]: Frame, px: number, py: number) {
  return px >= x && py >= y && px < x + w && py < y + h
}

/** The deepest element at a point; children never show outside their parent. */
function deepest(el: FakeElement, x: number, y: number): FakeElement | null {
  if (!contains(el.frame, x, y)) return null
  for (const child of el.children) {
    const hit = deepest(child, x, y)
    if (hit) return hit
  }
  return el
}

export interface FakeWindowInfo {
  pid: number
  id: number
  name?: string
  bounds: { X: number; Y: number; Width: number; Height: number }
}

/** `apps` front app first. */
export function fakeMac(apps: FakeApp[], windowInfo: FakeWindowInfo[] = []) {
  const log: string[] = []
  const order = [...apps]
  const byPid = (pid: number) => apps.find((app) => app.pid === pid)
  const own = (el: FakeElement, pid: number) => {
    el.pid = pid
    for (const child of el.children) own(child, pid)
  }
  for (const app of apps) {
    for (const window of app.windows) own(window, app.pid)
    if (app.menubar) own(app.menubar, app.pid)
    if (app.focused) own(app.focused, app.pid)
    if (app.tabMovesFocusTo) own(app.tabMovesFocusTo, app.pid)
  }

  const read = (el: FakeElement | FakeApp, name: string): unknown => {
    if ('windows' in el) {
      if (name === 'AXWindows') return array([...el.windows])
      if (name === 'AXFocusedUIElement') return el.focused
      return name === 'AXMenuBar' ? el.menubar : undefined
    }
    const [x, y, w, h] = el.frame
    const values: Record<string, unknown> = {
      AXRole: el.role,
      AXSubrole: el.subrole,
      AXTitle: el.title,
      AXValue: el.value,
      AXParent: el.parent,
      AXChildren: array(el.children),
      AXPosition: { value: `x:${x} y:${y}` },
      AXSize: { value: `w:${w} h:${h}` },
    }
    return values[name]
  }
  const axValue = (value: unknown) =>
    value && typeof value === 'object' && 'value' in value
      ? { ...(value as Value), description: { js: (value as Value).value } }
      : value

  const text = (js: string) => ({ js, isNil: () => false })
  const bridge = Object.assign(
    (value?: unknown) => (Array.isArray(value) ? array(value) : value),
    {
      CFStringGetTypeID: () => 1,
      CFBooleanGetTypeID: () => 2,
      CFNumberGetTypeID: () => 3,
      AXValueGetTypeID: () => 4,
      AXUIElementGetTypeID: () => 5,
      CFArrayGetTypeID: () => 6,
      CFGetTypeID: (value: unknown) => {
        if (typeof value === 'string') return 1
        const object = value as object
        return 'value' in object ? 4 : 'objectAtIndex' in object ? 6 : 5
      },
      CFEqual: (a: unknown, b: unknown) => a === b,
      AXIsProcessTrusted: () => true,
      AXUIElementCreateApplication: byPid,
      AXUIElementCreateSystemWide: () => ({}),
      AXUIElementCopyAttributeValue: (
        el: FakeElement | FakeApp,
        name: string,
        ref: AxRef,
      ) => {
        const value = axValue(read(el, name))
        if (value === undefined) return -25212
        ref[0] = value
        return 0
      },
      AXUIElementCopyMultipleAttributeValues: (
        el: FakeElement,
        names: ReturnType<typeof array>,
        _options: number,
        ref: AxRef,
      ) => {
        const values: unknown[] = []
        for (let i = 0; i < names.count; i++)
          values.push(axValue(read(el, names.objectAtIndex(i) as string)))
        ref[0] = array(values)
        return 0
      },
      AXUIElementSetAttributeValue: (
        el: FakeElement,
        name: string,
        value: unknown,
      ) => {
        log.push(`set ${name} ${el.title}`)
        if (name === 'AXValue') el.value = String(value)
        return 0
      },
      AXUIElementPerformAction: (el: FakeElement, action: string) => {
        log.push(`${action} ${el.title}`)
        if (action === 'AXRaise') {
          const windows = byPid(el.pid ?? 0)?.windows ?? []
          windows.unshift(...windows.splice(windows.indexOf(el), 1))
        }
        if (action === 'AXPress' && el.press === 0) el.onPress?.()
        return action === 'AXPress' ? el.press : 0
      },
      AXUIElementCopyElementAtPosition: (
        _system: unknown,
        x: number,
        y: number,
        ref: AxRef,
      ) => {
        for (const app of order) {
          for (const root of [app.menubar, ...app.windows]) {
            const hit = root && deepest(root, x, y)
            if (!hit) continue
            ref[0] = hit
            return 0
          }
        }
        return -25212
      },
      AXUIElementGetPid: (el: FakeElement, ref: AxRef) => {
        ref[0] = el.pid
        return 0
      },
      NSNumber: {
        numberWithBool: (value: boolean) => value,
      },
      NSRunningApplication: {
        runningApplicationWithProcessIdentifier: (pid: number) => {
          const app = byPid(pid)
          return {
            isNil: () => !app,
            localizedName: text(app?.name ?? ''),
            bundleIdentifier: text(app?.bundleId ?? `test.${app?.name}`),
            activateWithOptions: () => {
              if (app && app.canFront !== false)
                order.unshift(...order.splice(order.indexOf(app), 1))
            },
          }
        },
      },
      NSWorkspace: {
        sharedWorkspace: {
          runningApplications: array(
            apps.map((app) => ({
              activationPolicy: 0,
              processIdentifier: app.pid,
              localizedName: text(app.name),
              bundleIdentifier: text(app.bundleId ?? `test.${app.name}`),
            })),
          ),
          get frontmostApplication() {
            return { isNil: () => false, processIdentifier: order[0]?.pid }
          },
        },
      },
      CGWindowListCopyWindowInfo: () =>
        array(
          windowInfo.map((window) => ({
            kCGWindowOwnerPID: window.pid,
            kCGWindowLayer: 0,
            kCGWindowNumber: window.id,
            kCGWindowName: window.name,
            kCGWindowBounds: window.bounds,
          })),
        ),
      CGEventCreateMouseEvent: (
        _source: unknown,
        type: number,
        point: { x: number; y: number },
      ) => ({ type, point }),
      CGEventSetIntegerValueField: () => {},
      CGEventPost: (
        _tap: number,
        event: { type: number; point: { x: number; y: number } },
      ) => {
        if (event.type === 1)
          log.push(`mouse down ${event.point.x},${event.point.y}`)
      },
    },
  )
  const objc = {
    import: () => {},
    bindFunction: () => {},
    unwrap: (value: unknown) => value,
    deepUnwrap: (value: unknown) => value,
  }
  const systemEvents = {
    keystroke: (text: string) => {
      log.push(`keystroke ${JSON.stringify(text)}`)
      const app = order[0]
      if (text.includes('\t') && app?.tabMovesFocusTo) {
        app.focused = app.tabMovesFocusTo
      }
      const opened = text.includes('\n') && byPid(app?.newLineOpens ?? -1)
      if (opened) order.unshift(...order.splice(order.indexOf(opened), 1))
    },
    keyCode: (code: number) => {
      log.push(`key ${code}`)
    },
  }
  const run = new Function(
    'ObjC',
    '$',
    'Ref',
    'delay',
    'Application',
    `${MAC_APPS_SCRIPT}\nreturn run;`,
  )(
    objc,
    bridge,
    () => ({}),
    () => {},
    (name?: string) =>
      name === 'System Events'
        ? systemEvents
        : { processes: { whose: () => [{}] } },
  ) as (argv: string[]) => string
  return {
    log,
    run: (request: object): Record<string, unknown> =>
      JSON.parse(run([JSON.stringify(request)])),
  }
}
