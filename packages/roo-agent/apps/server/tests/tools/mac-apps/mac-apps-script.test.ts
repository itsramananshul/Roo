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
