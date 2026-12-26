import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { actingFor, currentActor } from '../actor'
import { setPickerValue } from './picker-field'

/** An `<input>` as the page-side setter sees it; the browser's own value rules are `accepts`. */
function fakeInput(
  type: string,
  initial: string,
  accepts: (value: string) => string = (value) => value,
  page: { readOnly?: boolean; disabled?: boolean; liftsOnFocus?: boolean } = {},
) {
  const events: string[] = []
  const byAgent: boolean[] = []
  class HTMLInputElement {
    stored = ''
    get value() {
      return this.stored
    }
    set value(next: string) {
      this.stored = accepts(next)
    }
  }
  const make = () =>
    Object.assign(new HTMLInputElement(), {
      localName: 'input',
      type,
      readOnly: page.readOnly ?? false,
      matches: () => page.disabled ?? false,
      focus(this: { readOnly: boolean }) {
        if (page.liftsOnFocus) this.readOnly = false
      },
      getRootNode: () => ({}),
      dispatchEvent: (event: { type: string }) => {
        events.push(event.type)
        byAgent.push(currentActor()?.acting === true)
      },
      ownerDocument: {
        createElement: () => make(),
        defaultView: {
          HTMLInputElement,
          Event: class {
            constructor(readonly type: string) {}
          },
        },
      },
    })
  const input = make()
  input.stored = initial
  const segment = {
    localName: 'span',
    getRootNode: () => ({ host: input }),
  }
  const session = (target: unknown) =>
    ({
      DOM: { resolveNode: async () => ({ object: { objectId: 'x' } }) },
      Runtime: {
        callFunctionOn: async (p: {
          functionDeclaration: string
          arguments?: { value: unknown }[]
        }) => ({
          result: {
            value: new Function(`return (${p.functionDeclaration})`)().call(
              target,
              ...(p.arguments ?? []).map((a) => a.value),
            ),
          },
        }),
      },
    }) as unknown as ProtocolApi
  return {
    events,
    byAgent,
    input,
    fill: (value: string) => setPickerValue(session(input), 1, value),
    fillSegment: (value: string) => setPickerValue(session(segment), 1, value),
  }
}

const isoDate = (v: string) => (/^\d{4}-\d\d-\d\d$/.test(v) ? v : '')

describe('setPickerValue', () => {
  it('puts a slider on the value asked for and tells the page', async () => {
    const slider = fakeInput('range', '20')
    expect(await slider.fill('55')).toBe(1)
    expect(slider.input.value).toBe('55')
    expect(slider.events).toEqual(['input', 'change'])
  })

  it('counts as something the agent does in the page', async () => {
    const slider = fakeInput('range', '20')
    await actingFor({ id: 'agent', acting: false }, () => slider.fill('55'))
    expect(slider.byAgent).toEqual([true, true])
  })

  it('sets the whole date when a segment is given a complete one', async () => {
    const date = fakeInput('date', '', isoDate)
    expect(await date.fillSegment('2026-03-04')).toBe(1)
    expect(date.input.value).toBe('2026-03-04')
  })

  it('leaves a segment given its own part to the keyboard', async () => {
    const date = fakeInput('date', '2025-01-02', isoDate)
    expect(await date.fillSegment('2026')).toBeUndefined()
    expect(date.input.value).toBe('2025-01-02')
  })

  it('refuses a value the field cannot hold and keeps the old one', async () => {
    const date = fakeInput('date', '2025-01-02', isoDate)
    await expect(date.fill('4 March')).rejects.toThrow('YYYY-MM-DD')
    const color = fakeInput('color', '#112233')
    await expect(color.fill('red')).rejects.toThrow('#rrggbb')
    expect([date.input.value, color.input.value]).toEqual([
      '2025-01-02',
      '#112233',
    ])
  })

  it('leaves a disabled or read-only field alone, unless focus frees it', async () => {
    const locked = fakeInput('date', '2025-01-02', isoDate, { readOnly: true })
    await expect(locked.fill('2026-03-04')).rejects.toThrow('read-only')
    const disabled = fakeInput('range', '20', undefined, { disabled: true })
    await expect(disabled.fill('55')).rejects.toThrow('disabled')
    expect([locked.input.value, disabled.input.value]).toEqual([
      '2025-01-02',
      '20',
    ])
    const freed = fakeInput('date', '', isoDate, {
      readOnly: true,
      liftsOnFocus: true,
    })
    expect(await freed.fill('2026-03-04')).toBe(1)
    expect(freed.input.value).toBe('2026-03-04')
  })

  it('is not for ordinary text fields', async () => {
    expect(await fakeInput('text', 'a').fill('b')).toBeUndefined()
  })
})
