import { describe, expect, it } from 'bun:test'
import {
  iconFromClassList,
  iconHints,
  isIconOnlyName,
  markDuplicateNames,
} from './icon-hints'

describe('iconHints', () => {
  it('leaves named, unique controls alone', () => {
    expect(iconHints({ role: 'button', name: 'Add to cart' })).toBeUndefined()
  })

  it('names an icon-font button and its row', () => {
    expect(
      iconHints({
        role: 'button',
        name: '',
        iconClasses: ['fa-solid fa-heart fa-lg'],
        containerText: 'Blue mug  $12.00',
      }),
    ).toBe('icon:heart; in:Blue mug $12.00')
  })

  it('reads an svg sprite fragment and svg titles first', () => {
    expect(
      iconHints({
        role: 'button',
        name: '',
        svgUseHref: '/assets/sprite.svg#icon-trash',
      }),
    ).toBe('icon:trash')
    expect(
      iconHints({
        role: 'button',
        name: '',
        svgTitle: 'Close dialog',
        svgUseHref: '#x',
      }),
    ).toBe('icon:close dialog')
  })

  it('falls back to image basenames, test ids and glyphs', () => {
    expect(
      iconHints({ role: 'link', name: '', imgSrc: '/img/cart.3f9a1c2b.svg' }),
    ).toBe('icon:cart')
    expect(
      iconHints({
        role: 'button',
        name: '',
        attributes: { 'data-testid': 'btn-closeModal' },
      }),
    ).toBe('icon:close modal')
    expect(iconHints({ role: 'button', name: '×' })).toBe('icon:close')
    expect(iconHints({ role: 'button', name: '⋮' })).toBe('icon:more')
  })

  it('uses material icon ligature text', () => {
    expect(
      iconHints({
        role: 'button',
        name: '',
        iconText: 'favorite_border',
        iconClasses: ['material-icons'],
      }),
    ).toBe('icon:favorite border')
  })

  it('adds the row to duplicate-named controls', () => {
    expect(
      iconHints({
        role: 'button',
        name: 'Remove',
        duplicateName: true,
        containerText: 'Red kettle   Qty 1',
      }),
    ).toBe('in:Red kettle Qty 1')
  })

  it('truncates long row text', () => {
    const hint = iconHints({
      role: 'button',
      name: 'Edit',
      duplicateName: true,
      containerText: 'x'.repeat(80),
    })
    expect(hint?.length).toBeLessThanOrEqual('in:'.length + 40)
    expect(hint?.endsWith('…')).toBe(true)
  })

  it('never calls an unlabelled text field an icon', () => {
    expect(
      iconHints({ role: 'textbox', name: '', attributes: { id: 'qty' } }),
    ).toBeUndefined()
    expect(
      iconHints({
        role: 'spinbutton',
        name: '',
        duplicateName: true,
        attributes: { name: 'qty' },
        containerText: 'Red kettle',
      }),
    ).toBe('in:Red kettle')
  })

  it('returns undefined for an icon-only control with nothing to go on', () => {
    expect(iconHints({ role: 'button', name: '' })).toBeUndefined()
  })
})

describe('icon helpers', () => {
  it('detects icon-only names', () => {
    expect(isIconOnlyName('')).toBe(true)
    expect(isIconOnlyName(' × ')).toBe(true)
    expect(isIconOnlyName('OK')).toBe(false)
    expect(isIconOnlyName('2')).toBe(false)
  })

  it('skips icon-font modifier classes', () => {
    expect(iconFromClassList('fa fa-fw fa-2x fa-trash')).toBe('trash')
    expect(iconFromClassList('bi bi-search')).toBe('search')
    expect(iconFromClassList('btn primary')).toBeUndefined()
  })

  it('marks duplicate role and name pairs', () => {
    const marked = markDuplicateNames([
      { role: 'button', name: 'Remove' },
      { role: 'button', name: 'Remove' },
      { role: 'link', name: 'Remove' },
      { role: 'button', name: 'Save' },
    ])
    expect(marked.map((node) => node.duplicateName)).toEqual([
      true,
      true,
      false,
      false,
    ])
  })
})
