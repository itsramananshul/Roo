/**
 * A ref is a position in the app's tree. When a list moves between `tree` and
 * the action (new mail on top), that position holds another row, and nothing
 * may be done to it. Runs the shipped script against made-up apps.
 */

import { describe, expect, it } from 'bun:test'
import {
  type MacAppsContext,
  macAppsInput,
  runMacApps,
} from '../../../src/tools/mac-apps/operations'
import { MacAppsSession } from '../../../src/tools/mac-apps/tree'
import { element, type FakeElement, fakeMac } from './fake-accessibility'

type Frame = FakeElement['frame']

/** An element known only by its value, as most list texts and popups are. */
function valued(role: string, value: string, frame: Frame): FakeElement {
  return Object.assign(element(role, '', frame), { value })
}

/** An app with one window holding `rows`, and the agent's side of it. */
function appWith(rows: FakeElement[]) {
  const window = element('AXWindow', 'Inbox', [0, 0, 400, 400], rows)
  window.subrole = 'AXStandardWindow'
  const item = element('AXMenuItem', 'Archive', [0, 20, 80, 20])
  const menubar = element(
    'AXMenuBar',
    '',
    [0, 0, 400, 20],
    [element('AXMenuBarItem', 'Message', [0, 0, 80, 20], [item])],
  )
  const mac = fakeMac([
    { pid: 11, name: 'FakeMail', windows: [window], menubar },
  ])
  const apps = [
    {
      pid: 11,
      name: 'FakeMail',
      bundleId: 'test.FakeMail',
      frontmost: true,
      windows: [{ index: 0, title: 'Inbox' }],
    },
  ]
  const ctx: MacAppsContext = {
    conversationId: 'c1',
    userRequest: () => 'delete the mail from Bob',
    session: new MacAppsSession(),
    platform: 'darwin',
    pollMs: 1,
    run: async (req) => ({
      ok: true,
      value: req.mode === 'apps' ? { apps } : mac.run(req),
    }),
  }
  const run = (args: Record<string, unknown>) =>
    runMacApps(macAppsInput.parse(args), ctx)
  return {
    log: mac.log,
    run,
    tree: async () => (await run({ action: 'tree', app: 'FakeMail' })).text,
    /** Puts `row` on top; every other row moves down by its height. */
    arrive(row: FakeElement) {
      const height = row.frame[3]
      const down = (el: FakeElement) => {
        el.frame[1] += height
        el.children.forEach(down)
      }
      window.children.forEach(down)
      const own = (el: FakeElement) => {
        el.pid = 11
        el.children.forEach(own)
      }
      own(row)
      row.parent = window
      window.children.unshift(row)
    },
  }
}

/** The ref on the outline line that contains `text`. */
function refOf(tree: string, text: string): string {
  const line = tree.split('\n').find((entry) => entry.includes(text))
  const ref = line?.match(/\[(e\d+)\]/)?.[1]
  if (!ref) throw new Error(`no ref for ${text}\n${tree}`)
  return ref
}

describe('a list that moved after the tree was read', () => {
  for (const role of ['AXRow', 'AXCell', 'AXStaticText', 'AXPopUpButton'])
    for (const action of ['click', 'press', 'select', 'scroll'])
      it(`refuses to ${action} another ${role}`, async () => {
        const row = (value: string, y: number) =>
          valued(role, value, [10, y, 300, 20])
        const app = appWith([row('Alice: invoice', 40), row('Bob: old', 60)])
        const ref = refOf(await app.tree(), 'Bob: old')
        app.arrive(row('Eve: contract', 40))
        const result = await app.run({
          action,
          ref,
          ...(action === 'select' && { option: 'Archive' }),
        })
        expect(result.isError).toBe(true)
        expect(result.text).toContain('is stale')
        expect(result.text).toContain('Nothing was done')
        expect(app.log).toEqual([])
      })

  it('still clicks a row that stayed where it was', async () => {
    const app = appWith([
      valued('AXCell', 'Alice: invoice', [10, 40, 300, 20]),
      valued('AXCell', 'Bob: old', [10, 60, 300, 20]),
    ])
    const ref = refOf(await app.tree(), 'Bob: old')
    const result = await app.run({ action: 'click', ref })
    expect(result.isError).toBeFalsy()
    expect(app.log).toEqual(['mouse down 160,70'])
  })
})

describe('elements whose value changes', () => {
  for (const role of ['AXTextField', 'AXTextArea', 'AXComboBox'])
    it(`keeps the ref of a ${role} after typing in it`, async () => {
      const field = valued(role, 'Draft', [10, 40, 300, 20])
      const app = appWith([field])
      const ref = refOf(await app.tree(), 'Draft')
      field.value = 'Draft, longer'
      for (const args of [
        { action: 'click' },
        { action: 'set_value', text: 'one' },
        { action: 'set_value', text: 'two' },
      ])
        expect((await app.run({ ...args, ref })).isError).toBeFalsy()
      expect(field.value).toBe('two')
    })

  it('keeps the ref of a popup after choosing an option', async () => {
    const popup = valued('AXPopUpButton', 'Red', [10, 40, 100, 20])
    const menu = element('AXMenu', '', [10, 40, 100, 40], [])
    menu.children = ['Red', 'Blue'].map((title, i) => {
      const item = element('AXMenuItem', title, [10, 40 + i * 20, 100, 20])
      item.parent = menu
      return item
    })
    menu.parent = popup
    popup.children = [menu]
    const app = appWith([popup])
    const ref = refOf(await app.tree(), 'PopUpButton')
    const first = await app.run({ action: 'select', ref, option: 'Blue' })
    expect(first.text).toContain('Chose "Blue"')
    popup.value = 'Blue'
    const again = await app.run({ action: 'select', ref, option: 'Red' })
    expect(again.text).toContain('Chose "Red"')
    // Somebody else changed it: look again first.
    popup.value = 'Green'
    expect((await app.run({ action: 'click', ref })).text).toContain('is stale')
  })
})

describe('rows known only by the texts in them', () => {
  const quantity = (row: FakeElement) => row.children[0]?.children[2]
  /** Row > cell > name, size, a quantity field and a Delete button. */
  const row = (name: string, y: number, size = '10 KB') =>
    element(
      'AXRow',
      '',
      [10, y, 300, 20],
      [
        element(
          'AXCell',
          '',
          [10, y, 300, 20],
          [
            valued('AXStaticText', name, [10, y, 100, 20]),
            valued('AXStaticText', size, [110, y, 50, 20]),
            valued('AXTextField', name.toLowerCase(), [160, y, 50, 20]),
            element('AXButton', 'Delete', [250, y, 40, 20]),
          ],
        ),
      ],
    )
  /** The refs of row, cell, name, size, field and button of a listed row. */
  const refsOf = (tree: string, name: string) => {
    const lines = tree.split('\n')
    const at = lines.findIndex((line) => line.includes(`"${name}"`))
    const ref = (line: number) => refOf(lines[line] ?? '', '')
    return {
      row: ref(at - 2),
      cell: ref(at - 1),
      field: ref(at + 2),
      button: ref(at + 3),
    }
  }

  for (const [part, args] of [
    ['row', { action: 'click' }],
    ['row', { action: 'select' }],
    ['cell', { action: 'click' }],
    ['button', { action: 'press' }],
    ['button', { action: 'click' }],
    ['field', { action: 'click' }],
    ['field', { action: 'set_value', text: '3' }],
  ] as const)
    it(`refuses to ${args.action} the ${part} of another row`, async () => {
      const app = appWith([row('Alice', 40), row('Bob', 60)])
      const refs = refsOf(await app.tree(), 'Bob')
      app.arrive(row('Eve', 40))
      const result = await app.run({ ...args, ref: refs[part] })
      expect(result.isError).toBe(true)
      expect(result.text).toContain('is stale')
      expect(result.text).toContain('Nothing was done')
      expect(app.log).toEqual([])
    })

  it('presses Delete in the row that stayed, also while its size changes', async () => {
    const bob = row('Bob', 60)
    const app = appWith([row('Alice', 40), bob])
    const refs = refsOf(await app.tree(), 'Bob')
    const size = bob.children[0]?.children[1]
    if (size) size.value = '4711 KB'
    const pressed = await app.run({ action: 'press', ref: refs.button })
    expect(pressed.isError).toBeFalsy()
    expect(app.log).toEqual(['AXPress Delete'])
  })

  it('sets the field of a row twice with the same ref', async () => {
    const bob = row('Bob', 60)
    const app = appWith([row('Alice', 40), bob])
    const refs = refsOf(await app.tree(), 'Bob')
    for (const text of ['one', 'two']) {
      const set = await app.run({ action: 'set_value', ref: refs.field, text })
      expect(set.isError).toBeFalsy()
      expect(quantity(bob)?.value).toBe(text)
    }
  })

  it('keeps the other refs of a row after setting a field in it', async () => {
    const bob = row('Bob', 60)
    const app = appWith([row('Alice', 40), bob])
    const refs = refsOf(await app.tree(), 'Bob')
    await app.run({ action: 'set_value', ref: refs.field, text: 'one' })
    app.log.length = 0
    const pressed = await app.run({ action: 'press', ref: refs.button })
    expect(pressed.isError).toBeFalsy()
    expect(app.log).toEqual(['AXPress Delete'])
    app.arrive(row('Eve', 40))
    const moved = await app.run({ action: 'press', ref: refs.button })
    expect(moved.text).toContain('is stale')
  })

  it('does not set the same-looking field of another row', async () => {
    const rows = [row('Alice', 40), row('Bob', 60)]
    for (const each of rows) Object.assign(quantity(each) ?? {}, { value: '1' })
    const app = appWith(rows)
    const refs = refsOf(await app.tree(), 'Bob')
    app.arrive(row('Eve', 40))
    const set = await app.run({
      action: 'set_value',
      ref: refs.field,
      text: '3',
    })
    expect(set.text).toContain('is stale')
    expect(app.log).toEqual([])
  })

  it('knows the row of refs from a part of the tree and from wait_for', async () => {
    const app = appWith([row('Alice', 40), row('Bob', 60)])
    const refs = refsOf(await app.tree(), 'Bob')
    const part = await app.run({ action: 'tree', ref: refs.cell })
    const found = await app.run({
      action: 'wait_for',
      app: 'FakeMail',
      role: 'AXButton',
    })
    const buttons = [
      refOf(part.text, '"Delete"'),
      found.text.match(/- (e\d+) Button/g)?.[1]?.match(/e\d+/)?.[0],
    ]
    for (const ref of buttons)
      expect((await app.run({ action: 'press', ref })).isError).toBeFalsy()
    expect(app.log).toEqual(['AXPress Delete', 'AXPress Delete'])
    app.arrive(row('Eve', 40))
    for (const ref of buttons)
      expect((await app.run({ action: 'press', ref })).text).toContain(
        'is stale',
      )
    expect(app.log).toHaveLength(2)
  })

  it('keeps menu refs usable when they are read together with a row', async () => {
    const app = appWith([row('Alice', 40), row('Bob', 60)])
    const refs = refsOf(await app.tree(), 'Bob')
    const both = await app.run({ action: 'tree', ref: refs.cell, menus: true })
    const ref = refOf(both.text, '"Archive"')
    expect((await app.run({ action: 'press', ref })).isError).toBeFalsy()
    expect(app.log).toEqual(['AXPress Archive'])
  })

  it('leaves a row as big as a page alone', async () => {
    const texts = Array.from({ length: 400 }, (_, i) =>
      valued('AXStaticText', `line ${i}`, [10, 40, 10, 10]),
    )
    const button = element('AXButton', 'Reply', [10, 40, 40, 20])
    const app = appWith([
      element('AXRow', '', [10, 40, 300, 300], [button, ...texts]),
    ])
    const ref = refOf(await app.tree(), '"Reply"')
    if (texts[0]) texts[0].value = 'changed'
    expect((await app.run({ action: 'press', ref })).isError).toBeFalsy()
  })
})
