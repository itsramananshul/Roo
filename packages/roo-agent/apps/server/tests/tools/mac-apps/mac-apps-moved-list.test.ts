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
  const mac = fakeMac([{ pid: 11, name: 'FakeMail', windows: [window] }])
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

  it('keeps the ref of a control whose value changed when it was pressed', async () => {
    const button = valued('AXButton', 'Muted', [10, 40, 100, 20])
    button.onPress = () => {
      button.value = button.value === 'Muted' ? 'Sound on' : 'Muted'
    }
    const app = appWith([button])
    const ref = refOf(await app.tree(), 'Muted')
    for (const value of ['Sound on', 'Muted', 'Sound on']) {
      const result = await app.run({ action: 'press', ref })
      expect(result.text).not.toContain('is stale')
      expect(button.value).toBe(value)
    }
    // The app changed it by itself: look again first.
    button.value = 'No device'
    expect((await app.run({ action: 'press', ref })).text).toContain('is stale')
    expect(app.log).toHaveLength(3)
  })

  it('refuses the item that took the place of a pressed one', async () => {
    const button = (value: string, y: number) =>
      valued('AXButton', value, [10, y, 300, 20])
    const [apples, pears, plums] = [
      button('Remove apples', 40),
      button('Remove pears', 60),
      button('Remove plums', 80),
    ]
    const app = appWith([apples, pears, plums])
    const window = apples.parent
    // Like a table that uses its elements again for the items that are left.
    apples.onPress = () => {
      apples.value = pears.value
      pears.value = plums.value
      window?.children.pop()
    }
    const ref = refOf(await app.tree(), 'Remove apples')
    await app.run({ action: 'press', ref })
    expect(apples.value).toBe('Remove pears')
    expect((await app.run({ action: 'press', ref })).text).toContain('is stale')
    expect(app.log).toHaveLength(1)
  })

  it('refuses a switch whose row shows another item after it was pressed', async () => {
    const name = valued('AXStaticText', 'Alice', [10, 40, 100, 20])
    const button = valued('AXButton', 'Block', [120, 40, 100, 20])
    const row = element('AXRow', '', [10, 40, 300, 20], [name, button])
    // A list of the same length, sorted anew.
    button.onPress = () => {
      name.value = 'Bob'
      button.value = 'Unblock'
    }
    const app = appWith([row])
    const ref = refOf(await app.tree(), 'Block')
    await app.run({ action: 'press', ref })
    expect((await app.run({ action: 'press', ref })).text).toContain('is stale')
    expect(app.log).toHaveLength(1)
  })

  for (const role of ['AXRow', 'AXCell', 'AXStaticText'])
    it(`refuses a ${role} that shows something else after it was pressed`, async () => {
      const row = valued(role, 'Alice: invoice', [10, 40, 300, 20])
      row.onPress = () => {
        row.value = 'Bob: old'
      }
      const app = appWith([row])
      const ref = refOf(await app.tree(), 'Alice')
      await app.run({ action: 'press', ref })
      expect((await app.run({ action: 'press', ref })).text).toContain(
        'is stale',
      )
      expect(app.log).toHaveLength(1)
    })

  it('never takes a button for any other once its value is gone', async () => {
    const button = valued('AXButton', 'Undo', [10, 40, 100, 20])
    button.onPress = () => {
      button.value = ''
    }
    const app = appWith([button])
    const ref = refOf(await app.tree(), 'Undo')
    await app.run({ action: 'press', ref })
    app.arrive(valued('AXButton', 'Erase', [10, 40, 100, 20]))
    expect((await app.run({ action: 'press', ref })).text).toContain('is stale')
    expect(app.log).toHaveLength(1)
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
