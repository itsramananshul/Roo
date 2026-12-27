import { describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import {
  documentFilePart,
  documentFileParts,
  withoutDocumentFileParts,
} from '../../src/agent/attachments'

const csv = {
  name: 'sales.csv',
  mediaType: 'text/csv',
  data: 'data:text/csv;base64,YSxiCg==',
}
const png = {
  name: 'chart.png',
  mediaType: 'image/png',
  data: 'data:image/png;base64,iVBORw0KGgo=',
}

describe('document file parts', () => {
  it('marks saved documents so the model is sent their text instead', () => {
    const document = documentFilePart({
      name: 'ticket.png',
      mediaType: 'image/png',
      url: 'data:image/png;base64,AAAA',
      text: 'Gate B12',
      details: { format: 'image' },
    })
    expect(document).toEqual({
      type: 'file',
      mediaType: 'image/png',
      url: 'data:image/png;base64,AAAA',
      filename: 'ticket.png',
      rooDocument: true,
    })
    const vision = {
      type: 'file' as const,
      mediaType: 'image/png',
      url: 'data:image/png;base64,BBBB',
      filename: 'photo.png',
    }
    const message: UIMessage = {
      id: 'u1',
      role: 'user',
      parts: [{ type: 'text', text: 'look' }, vision, document],
    }
    expect(withoutDocumentFileParts([message])[0]?.parts).toEqual([
      { type: 'text', text: 'look' },
      vision,
    ])
  })

  it('marks unsupported vision images as documents when the model cannot see them', () => {
    expect(documentFileParts([csv, png]).map((part) => part.filename)).toEqual([
      'sales.csv',
    ])
    const included = documentFileParts([csv, png], {
      includeVisionImages: true,
    })
    expect(included.map((part) => part.filename)).toEqual([
      'sales.csv',
      'chart.png',
    ])
    expect(included.every((part) => part.rooDocument)).toBe(true)
    expect(included[1]).toMatchObject({
      mediaType: 'image/png',
      url: png.data,
    })
  })
})
