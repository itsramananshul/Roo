import { describe, expect, it } from 'bun:test'
import type { ScriptRequest } from '../../../src/tools/mac-apps/script'
import { element, type FakeApp, fakeMac } from './fake-accessibility'

function act(
  op: 'press' | 'click' | 'select',
  window: string,
  path: number[],
  role: string,
  title: string,
): ScriptRequest {
  return {
    mode: 'act',
    op,
    target: {
      pid: 1,
      root: { kind: 'window', index: 0, title: window },
      path,
      role,
      title,
    },
  }
}

const archive = (press = 0) =>
  element(
    'AXWindow',
    'Mail',
    [0, 0, 500, 400],
    [
      element(
        'AXButton',
        'Archive',
        [100, 100, 40, 20],
        [element('AXImage', 'icon', [110, 100, 20, 20])],
        press,
      ),
    ],
  )
const withDelete = (title: string) =>
  element(
    'AXWindow',
    title,
    [0, 0, 500, 400],
    [element('AXButton', 'Delete', [100, 100, 40, 20])],
  )
const clickArchive = act('click', 'Mail', [0], 'AXButton', 'Archive')

describe('acting on a ref with the same-title window moved to front', () => {
  it('reports the old ref as stale instead of acting in the other window', () => {
    const app: FakeApp = {
      pid: 1,
      name: 'Mail',
      windows: [
        element(
          'AXWindow',
          'Untitled',
          [0, 0, 500, 400],
          [element('AXButton', 'Send', [100, 100, 40, 20])],
        ),
        element(
          'AXWindow',
          'Untitled',
          [500, 0, 500, 400],
          [element('AXButton', 'Send', [600, 100, 40, 20])],
        ),
      ],
    }
    const mac = fakeMac([app])
    const target: ScriptRequest = {
      mode: 'act',
      op: 'press',
      target: {
        pid: 1,
        root: { kind: 'window', index: 0, title: 'Untitled' },
        path: [0],
        role: 'AXButton',
        title: 'Send',
        frame: { x: 100, y: 100, w: 40, h: 20 },
      },
    }
    expect(mac.run(target)).toMatchObject({ did: 'AXPress' })
    app.windows = [
      app.windows[1] as (typeof app.windows)[number],
      app.windows[0] as (typeof app.windows)[number],
    ]
    expect(mac.run(target)).toMatchObject({ error: 'stale' })
    expect(mac.log).toEqual(['AXPress Send'])
  })

  it('finds the right same-title window by its stored frame after reorder', () => {
    const app: FakeApp = {
      pid: 1,
      name: 'Mail',
      windows: [
        element(
          'AXWindow',
          'Untitled',
          [0, 0, 500, 400],
          [element('AXButton', 'Send', [100, 100, 40, 20])],
        ),
        element(
          'AXWindow',
          'Untitled',
          [500, 0, 500, 400],
          [element('AXButton', 'Send', [600, 100, 40, 20])],
        ),
      ],
    }
    const mac = fakeMac([app])
    const target: ScriptRequest = {
      mode: 'act',
      op: 'press',
      target: {
        pid: 1,
        root: {
          kind: 'window',
          index: 0,
          title: 'Untitled',
          frame: { x: 0, y: 0, w: 500, h: 400 },
        },
        path: [0],
        role: 'AXButton',
        title: 'Send',
        frame: { x: 100, y: 100, w: 40, h: 20 },
      },
    }
    expect(mac.run(target)).toMatchObject({ did: 'AXPress' })
    app.windows = [
      app.windows[1] as (typeof app.windows)[number],
      app.windows[0] as (typeof app.windows)[number],
    ]
    expect(mac.run(target)).toMatchObject({ did: 'AXPress' })
    expect(mac.log).toEqual(['AXPress Send', 'AXPress Send'])
  })

  it('does not stale a ref when its element only moved inside a unique window', () => {
    const app: FakeApp = {
      pid: 1,
      name: 'Mail',
      windows: [
        element(
          'AXWindow',
          'Mail',
          [0, 0, 500, 400],
          [element('AXButton', 'Archive', [130, 100, 40, 20])],
        ),
      ],
    }
    const mac = fakeMac([app])
    const target: ScriptRequest = {
      mode: 'act',
      op: 'press',
      target: {
        pid: 1,
        root: {
          kind: 'window',
          index: 0,
          title: 'Mail',
          frame: { x: 0, y: 0, w: 500, h: 400 },
        },
        path: [0],
        role: 'AXButton',
        title: 'Archive',
        frame: { x: 100, y: 100, w: 40, h: 20 },
      },
    }
    expect(mac.run(target)).toMatchObject({ did: 'AXPress' })
  })
})

describe('matching a window to its screenshot id', () => {
  it('uses the window name when two windows share the same bounds', () => {
    const budget = element('AXWindow', 'Budget', [0, 0, 500, 400])
    const letters = element('AXWindow', 'Letters', [0, 0, 500, 400])
    const mac = fakeMac(
      [{ pid: 1, name: 'Mail', windows: [budget, letters] }],
      [
        {
          pid: 1,
          id: 11,
          name: 'Budget',
          bounds: { X: 0, Y: 0, Width: 500, Height: 400 },
        },
        {
          pid: 1,
          id: 22,
          name: 'Letters',
          bounds: { X: 0, Y: 0, Width: 500, Height: 400 },
        },
      ],
    )
    expect(mac.run({ mode: 'window_id', pid: 1, window: 1 })).toMatchObject({
      id: 22,
      window: { title: 'Letters' },
    })
    expect(
      mac.run({ mode: 'window_id', pid: 1, window: 'Letters' }),
    ).toMatchObject({ id: 22, window: { title: 'Letters' } })
    expect(mac.run({ mode: 'window_id', pid: 1, window: 0 })).toMatchObject({
      id: 11,
      window: { title: 'Budget' },
    })
  })

  it('ignores a distant same-name window when another matches the bounds', () => {
    const budget = element('AXWindow', 'Budget', [0, 0, 500, 400])
    const mac = fakeMac(
      [{ pid: 1, name: 'Mail', windows: [budget] }],
      [
        {
          pid: 1,
          id: 11,
          bounds: { X: 0, Y: 0, Width: 500, Height: 400 },
        },
        {
          pid: 1,
          id: 33,
          name: 'Budget',
          bounds: { X: 900, Y: 900, Width: 500, Height: 400 },
        },
      ],
    )
    expect(mac.run({ mode: 'window_id', pid: 1, window: 0 })).toMatchObject({
      id: 11,
      window: { title: 'Budget' },
    })
  })
})

describe('finding elements for wait_for', () => {
  it('finds a shallow dialog before a long list reaches the node limit', () => {
    const rows = Array.from({ length: 3200 }, (_, index) =>
      element('AXRow', `row ${index}`, [0, index, 10, 1]),
    )
    const window = element(
      'AXWindow',
      'Mail',
      [0, 0, 500, 400],
      [
        element('AXTable', '', [0, 0, 500, 300], rows),
        element('AXSheet', 'Save', [50, 50, 300, 150]),
      ],
    )
    const mac = fakeMac([{ pid: 1, name: 'Mail', windows: [window] }])
    const result = mac.run({
      mode: 'find',
      pid: 1,
      role: 'AXSheet',
      maxNodes: 3000,
    })
    expect(result.matches).toMatchObject([
      { role: 'AXSheet', title: 'Save', path: [1] },
    ])
  })
})

describe('clicking a listed element', () => {
  it('clicks an element that is on top', () => {
    const mac = fakeMac([{ pid: 1, name: 'Mail', windows: [archive()] }])
    expect(mac.run(clickArchive)).toMatchObject({ did: 'click' })
    expect(mac.log).toEqual(['mouse down 120,110'])
  })

  it('raises the window of an element behind another window first', () => {
    const app: FakeApp = {
      pid: 1,
      name: 'Mail',
      windows: [withDelete('Front'), archive()],
    }
    const mac = fakeMac([app])
    expect(mac.run(clickArchive)).toMatchObject({ did: 'click' })
    expect(mac.log).toEqual(['AXRaise Mail', 'mouse down 120,110'])
  })

  it.each(['click', 'press'] as const)(
    'does not %s into another app that stays in front',
    (op) => {
      const mac = fakeMac([
        { pid: 2, name: 'Terminal', windows: [withDelete('zsh')] },
        { pid: 1, name: 'Mail', windows: [archive(-25206)], canFront: false },
      ])
      expect(
        mac.run(act(op, 'Mail', [0], 'AXButton', 'Archive')),
      ).toMatchObject({
        error: 'covered',
        now: { title: 'Delete' },
        app: { name: 'Terminal' },
      })
      expect(mac.log.join()).not.toContain('mouse')
    },
  )

  it.each([2400, 300])(
    'does not click a row scrolled out of view at y=%d',
    (y) => {
      const list = element(
        'AXWindow',
        'List',
        [0, 0, 500, 400],
        [
          element(
            'AXScrollArea',
            '',
            [0, 0, 500, 200],
            [element('AXRow', 'row 90', [0, y, 500, 20])],
          ),
        ],
      )
      const mac = fakeMac([{ pid: 1, name: 'Mail', windows: [list] }])
      expect(
        mac.run(act('click', 'List', [0, 0], 'AXRow', 'row 90')),
      ).toMatchObject({ error: 'covered' })
      expect(mac.log.join()).not.toContain('mouse')
    },
  )
})

describe('pressing something that opens a dialog', () => {
  // The app is still inside the press, so macOS gives up waiting (-25204).
  const UNANSWERED = -25204

  it('does not click a button it already pressed', () => {
    const mac = fakeMac([
      { pid: 1, name: 'Mail', windows: [archive(UNANSWERED)] },
    ])
    expect(
      mac.run(act('press', 'Mail', [0], 'AXButton', 'Archive')),
    ).toMatchObject({ did: 'AXPress', unanswered: true })
    expect(mac.log).toEqual(['AXPress Archive'])
  })

  it('still clicks an element that has no press action', () => {
    const mac = fakeMac([{ pid: 1, name: 'Mail', windows: [archive(-25206)] }])
    expect(
      mac.run(act('press', 'Mail', [0], 'AXButton', 'Archive')),
    ).toMatchObject({ did: 'click' })
    expect(mac.log).toEqual(['AXPress Archive', 'mouse down 120,110'])
  })

  it('does not report a chosen tab or menu item as failed', () => {
    const tab = element('AXRadioButton', 'All', [0, 0, 9, 9], [], UNANSWERED)
    const item = element('AXMenuItem', 'Print…', [0, 0, 0, 0], [], UNANSWERED)
    const mac = fakeMac([
      {
        pid: 1,
        name: 'Mail',
        windows: [element('AXWindow', 'Mail', [0, 0, 500, 400], [tab])],
        menubar: element(
          'AXMenuBar',
          '',
          [0, 0, 0, 0],
          [
            element(
              'AXMenuBarItem',
              'File',
              [0, 0, 0, 0],
              [element('AXMenu', '', [0, 0, 0, 0], [item])],
            ),
          ],
        ),
      },
    ])
    expect(
      mac.run(act('select', 'Mail', [0], 'AXRadioButton', 'All')),
    ).toMatchObject({ did: 'AXPress', unanswered: true })
    expect(
      mac.run({ mode: 'menu', pid: 1, path: ['File', 'Print…'] }),
    ).toMatchObject({ did: 'menu', unanswered: true })
  })
})

describe('typing with tabs in the text', () => {
  it('checks the focused field again after a tab', () => {
    const name = element('AXTextField', '', [0, 0, 100, 20])
    name.value = ''
    const password = element('AXTextField', '', [0, 30, 100, 20])
    password.subrole = 'AXSecureTextField'
    password.value = ''
    const app: FakeApp = {
      pid: 1,
      name: 'Mail',
      windows: [
        element('AXWindow', 'Compose', [0, 0, 500, 400], [name, password]),
      ],
      focused: name,
      tabMovesFocusTo: password,
    }
    const mac = fakeMac([app])
    const result = mac.run({
      mode: 'keys',
      blocked: [],
      text: 'bob\tsecret\n',
    })
    expect(result).toMatchObject({ refused: 'secure' })
    expect(mac.log.join(' ')).toContain('bob')
    expect(mac.log.join(' ')).not.toContain('secret')
  })
})

describe('a ref whose element changes', () => {
  it('reports a title that disappeared as stale', () => {
    const button = element('AXButton', 'Archive', [100, 100, 40, 20])
    const app: FakeApp = {
      pid: 1,
      name: 'Mail',
      windows: [element('AXWindow', 'Mail', [0, 0, 500, 400], [button])],
    }
    const mac = fakeMac([app])
    const target: ScriptRequest = {
      mode: 'act',
      op: 'press',
      target: {
        pid: 1,
        root: { kind: 'window', index: 0, title: 'Mail' },
        path: [0],
        role: 'AXButton',
        title: 'Archive',
      },
    }
    button.title = ''
    expect(mac.run(target)).toMatchObject({ error: 'stale' })
    expect(mac.log).toEqual([])
  })
})

describe('typing separators after a tab', () => {
  it('checks the focused field before a newline after a tab', () => {
    const name = element('AXTextField', '', [0, 0, 100, 20])
    name.value = ''
    const password = element('AXTextField', '', [0, 30, 100, 20])
    password.subrole = 'AXSecureTextField'
    password.value = ''
    const app: FakeApp = {
      pid: 1,
      name: 'Mail',
      windows: [
        element('AXWindow', 'Compose', [0, 0, 500, 400], [name, password]),
      ],
      focused: name,
      tabMovesFocusTo: password,
    }
    const mac = fakeMac([app])
    const result = mac.run({
      mode: 'keys',
      blocked: [],
      text: 'bob\t\nsecret\n',
    })
    expect(result).toMatchObject({ refused: 'secure' })
    expect(mac.log.join(' ')).toContain('bob')
    expect(mac.log.join(' ')).not.toContain('secret')
    expect(mac.log).not.toContain('keystroke "\\n"')
  })
})

describe('a text field named only by its value', () => {
  it('can be set twice with the same ref', () => {
    const field = element('AXTextField', '', [0, 0, 100, 20])
    const app: FakeApp = {
      pid: 1,
      name: 'Mail',
      windows: [element('AXWindow', 'Mail', [0, 0, 500, 400], [field])],
    }
    const mac = fakeMac([app])
    const target: ScriptRequest = {
      mode: 'act',
      op: 'set_value',
      value: 'helo',
      target: {
        pid: 1,
        root: { kind: 'window', index: 0, title: 'Mail' },
        path: [0],
        role: 'AXTextField',
        title: '',
      },
    }
    expect(mac.run(target)).toMatchObject({
      did: 'set_value',
      after: 'helo',
    })
    expect(
      mac.run({ ...target, value: 'hello' } as ScriptRequest),
    ).toMatchObject({ did: 'set_value', after: 'hello' })
  })
})
