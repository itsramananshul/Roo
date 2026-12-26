import { describe, expect, it } from 'bun:test'
import { pageWithFrame } from './focus-fight.test-support'

const values = (fields: { value: string }[]) => fields.map((f) => f.value)

describe('filling a password while a frame takes the keyboard', () => {
  it('gives the frame nothing and the field all of it', async () => {
    const { frame, fields, input } = pageWithFrame({
      type: 'password',
      steals: true,
    })
    await input.fill('e1', 'Fake-1 pass')
    expect(frame.got).toBe('')
    expect(values(fields)).toEqual(['Fake-1 pass'])
  })

  it('replaces the old password, or adds to it with clear:false', async () => {
    const { fields, input } = pageWithFrame({ type: 'password' })
    await input.fill('e1', 'old')
    await input.fill('e1', 'new')
    expect(values(fields)).toEqual(['new'])
    await input.fill('e1', 'er', { clear: false })
    expect(values(fields)).toEqual(['newer'])
  })
})

describe('filling a password in a page with scripts of its own', () => {
  it('does not wait for a timer the page has replaced', async () => {
    const { fields, input } = pageWithFrame({
      type: 'password',
      stopsTimers: true,
    })
    const filling = input.fill('e1', 'Fake-1').then(() => 'done')
    expect(await Promise.race([filling, Bun.sleep(2_000)])).toBe('done')
    expect(values(fields)).toEqual(['Fake-1'])
  })

  it('leaves the text to a page that enters it on beforeinput', async () => {
    const { fields, input } = pageWithFrame({ type: 'password' })
    const [field] = fields
    if (!field) throw new Error('field missing')
    field.onEvent = ({ type, data }) => {
      if (type !== 'beforeinput') return true
      field.value += data?.toUpperCase()
      return false
    }
    await input.fill('e1', 'abc')
    expect(values(fields)).toEqual(['ABC'])
  })
})

describe('filling a code', () => {
  const anySite = () => {}

  it('goes from box to box, whether or not the page moves the focus', async () => {
    for (const moves of [true, false]) {
      const { frame, fields, input } = pageWithFrame({ boxes: 6, steals: true })
      if (moves) {
        for (const [i, box] of fields.entries())
          box.onInput = () => fields[i + 1]?.focus()
      }
      expect(await input.fillCode('e1', '481516', anySite)).toBe('filled')
      expect(values(fields)).toEqual([...'481516'])
      expect(frame.got).toBe('')
    }
  })

  it('enters nothing when the site of the field is refused', async () => {
    const { fields, input } = pageWithFrame({ origin: 'https://evil.test' })
    const filling = input.fillCode('e1', '481516', (origin) => {
      throw new Error(`refused ${origin}`)
    })
    await expect(filling).rejects.toThrow('refused https://evil.test')
    expect(values(fields)).toEqual([''])
  })

  it('tells a page that does not take the code from one that went on with it', async () => {
    const emptied = pageWithFrame()
    const [field] = emptied.fields
    if (field) field.onInput = () => (field.value = '')
    expect(await emptied.input.fillCode('e1', '481516', anySite)).toBe(
      'changed',
    )

    const sent = pageWithFrame()
    const [last] = sent.fields
    if (last) last.onInput = () => (last.isConnected = last.value.length < 6)
    expect(await sent.input.fillCode('e1', '481516', anySite)).toBe('went on')
  })
})
