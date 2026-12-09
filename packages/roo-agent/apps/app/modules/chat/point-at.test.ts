import { describe, expect, it } from 'bun:test'
import {
  insertPointedNote,
  type PointedElement,
  pointedCropFile,
  pointedNote,
} from './point-at'

const picked: PointedElement = {
  status: 'picked',
  url: 'https://app.example/reports',
  ref: 'e12',
  role: 'button',
  name: 'Export   CSV',
  crop: { data: btoa('PNGDATA'), mimeType: 'image/png' },
}

describe('point at it', () => {
  it('names the element, its ref and the page', () => {
    expect(pointedNote(picked)).toBe(
      '[Pointed at: button "Export CSV" (ref e12) on https://app.example/reports]',
    )
    expect(
      pointedNote({
        status: 'picked',
        url: '',
        role: '',
        name: '',
        tag: 'div',
      }),
    ).toBe('[Pointed at: div]')
  })

  it('adds the note on its own line after what was typed', () => {
    expect(insertPointedNote('', '[n]')).toBe('[n] ')
    expect(insertPointedNote('why is this broken?  ', '[n]')).toBe(
      'why is this broken?\n[n] ',
    )
  })

  it('turns the crop into an image file', async () => {
    const file = pointedCropFile(picked)
    expect(file?.name).toBe('pointed-export-csv.png')
    expect(file?.type).toBe('image/png')
    expect(await file?.text()).toBe('PNGDATA')
    expect(pointedCropFile({ ...picked, crop: undefined })).toBeNull()
  })
})
