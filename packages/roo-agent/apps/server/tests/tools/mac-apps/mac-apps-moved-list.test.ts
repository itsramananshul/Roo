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
