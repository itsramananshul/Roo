import { describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import {
  checkLocalFile,
  decodeDataUrl,
  findFilePartTargets,
  findTextPreviewTargets,
  isPdfBytes,
  localPathFromHref,
  openableBlobFromDataUrl,
  parseDelimited,
  pdfBlobFromDataUrl,
  rawFileUrl,
  resolveLocalHref,
  toLocalPath,
} from './message-previews'

describe('findTextPreviewTargets', () => {
  it('finds absolute local paths by kind, in backticks or bare', () => {
    const targets = findTextPreviewTargets(
      [
        'Saved the chart to `/Users/me/My Charts/sales.png`.',
        'Data: /Users/me/out/report.csv and /tmp/deck.pptx.',
        'The PDF is at file:///Users/me/a%20b.pdf',
      ].join('\n'),
    )
    expect(targets.map((t) => [t.kind, t.name])).toEqual([
      ['image', 'sales.png'],
      ['csv', 'report.csv'],
      ['office', 'deck.pptx'],
      ['pdf', 'a b.pdf'],
    ])
    expect(targets[0]?.source).toEqual({
      type: 'path',
      path: '/Users/me/My Charts/sales.png',
    })
    expect(targets[1]?.delimiter).toBe(',')
  })

  it('finds a bare path wrapped in bold markers', () => {
    const targets = findTextPreviewTargets('Saved to **/Users/me/a.pdf**')
    expect(targets.map((t) => [t.kind, t.name])).toEqual([['pdf', 'a.pdf']])
    expect(targets[0]?.source).toEqual({
      type: 'path',
      path: '/Users/me/a.pdf',
    })
  })

  it('ignores URLs, relative paths, traversal and unknown extensions', () => {
    expect(
      findTextPreviewTargets(
        'See https://example.com/a.png, ./local.png, a/b.png, /etc/../x.png, /usr/bin/tool and /tmp/x.csv.bak',
      ),
    ).toEqual([])
  })

  it('skips images the Markdown renderer already shows', () => {
    const targets = findTextPreviewTargets(
      '![chart](/Users/me/chart.png)\nAlso /Users/me/chart.png and /Users/me/data.tsv',
    )
    expect(targets.map((t) => t.name)).toEqual(['data.tsv'])
    expect(targets[0]?.delimiter).toBe('\t')
  })

  it('skips them when the reply encoded the name', () => {
    expect(
      findTextPreviewTargets(
        '![a](/Users/me/a%20b.png) ![b](/Users/me/100%25.png) in `/Users/me/a b.png`',
      ),
    ).toEqual([])
  })

  it('skips them when the reply put the path in angle brackets', () => {
    expect(
      findTextPreviewTargets(
        [
          '![a](</Users/me/a b.png>) saved at `/Users/me/a b.png`',
          '![c](</Users/me/chart (1).png> "Chart") at `/Users/me/chart (1).png`',
          '![d](</Users/me/d.png>) at /Users/me/d.png',
        ].join('\n'),
      ),
    ).toEqual([])
  })

  it('previews images the Markdown renderer refuses to show', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    const targets = findTextPreviewTargets(
      `![a](file:///Users/me/a%20b.png) and ![b](${png})`,
    )
    expect(targets.map((t) => t.source)).toEqual([
      { type: 'path', path: '/Users/me/a b.png' },
      { type: 'url', url: png },
    ])
  })

  it('finds Windows paths the same way', () => {
    const targets = findTextPreviewTargets(
      [
        'Saved the chart to `C:\\Users\\Jo Smith\\sales.png`.',
        'Data: C:\\Users\\me\\report.csv and D:/out/deck.pptx.',
        'The PDF is at file:///C:/Users/me/a%20b.pdf',
        '![plot](C:\\Users\\me\\plot.png)',
        'The table is at file:///C:\\Users\\me\\t.csv',
        'Not C:\\Users\\..\\x.png or https://example.com/a.png',
      ].join('\n'),
    )
    expect(targets.map((t) => [t.kind, t.name, t.source])).toEqual([
      [
        'image',
        'sales.png',
        { type: 'path', path: 'C:\\Users\\Jo Smith\\sales.png' },
      ],
      [
        'csv',
        'report.csv',
        { type: 'path', path: 'C:\\Users\\me\\report.csv' },
      ],
      ['office', 'deck.pptx', { type: 'path', path: 'D:/out/deck.pptx' }],
      ['pdf', 'a b.pdf', { type: 'path', path: 'C:/Users/me/a b.pdf' }],
      ['image', 'plot.png', { type: 'path', path: 'C:\\Users\\me\\plot.png' }],
      ['csv', 't.csv', { type: 'path', path: 'C:/Users/me/t.csv' }],
    ])
  })

  it('previews inline data URLs once', () => {
    const url = 'data:image/png;base64,iVBORw0KGgo='
    const targets = findTextPreviewTargets(`${url} and again ${url}`)
    expect(targets).toHaveLength(1)
    expect(targets[0]).toMatchObject({
      kind: 'image',
      source: { type: 'url', url },
    })
  })
})

describe('file parts', () => {
  it('maps attachments to previews by media type', () => {
    const message: UIMessage = {
      id: 'm',
      role: 'user',
      parts: [
        { type: 'text', text: 'here' },
        {
          type: 'file',
          mediaType: 'application/pdf',
          filename: 'spec.pdf',
          url: 'data:application/pdf;base64,AAA=',
        },
        {
          type: 'file',
          mediaType: 'image/jpeg',
          url: 'file:///Users/me/photo.jpg',
        },
      ],
    }
    expect(findFilePartTargets(message)).toMatchObject([
      { kind: 'pdf', name: 'spec.pdf', source: { type: 'url' } },
      {
        kind: 'image',
        source: { type: 'path', path: '/Users/me/photo.jpg' },
      },
    ])
  })
})

describe('local URLs', () => {
  it('builds the files/raw contract URL', () => {
    expect(rawFileUrl('http://127.0.0.1:9100', '/a b/c.pdf')).toBe(
      'http://127.0.0.1:9100/files/raw?path=%2Fa+b%2Fc.pdf',
    )
    expect(
      rawFileUrl('http://127.0.0.1:9100', '/x.xlsx', { download: true }),
    ).toBe('http://127.0.0.1:9100/files/raw?path=%2Fx.xlsx&download=1')
  })

  it('rewrites only local Markdown targets with a known extension', () => {
    const base = 'http://127.0.0.1:9100'
    expect(resolveLocalHref('/Users/me/c.png', base)).toBe(
      `${base}/files/raw?path=%2FUsers%2Fme%2Fc.png`,
    )
    expect(resolveLocalHref('https://x.dev/c.png', base)).toBe(
      'https://x.dev/c.png',
    )
    expect(resolveLocalHref('/docs/page', base)).toBe('/docs/page')
    expect(resolveLocalHref('/Users/me/c.png', undefined)).toBe(
      '/Users/me/c.png',
    )
  })

  it('loads an image whose name the Markdown renderer has encoded', () => {
    const base = 'http://127.0.0.1:9100'
    expect(resolveLocalHref('/Users/me/my%20caf%C3%A9.png', base)).toBe(
      rawFileUrl(base, '/Users/me/my café.png'),
    )
    expect(resolveLocalHref('/Users/me/100%.png', base)).toBe(
      rawFileUrl(base, '/Users/me/100%.png'),
    )
    expect(resolveLocalHref('/Users/me/a%2Fb%5Cc%20d.png', base)).toBe(
      rawFileUrl(base, '/Users/me/a%2Fb%5Cc d.png'),
    )
  })

  it('normalizes file URLs and refuses non-absolute paths', () => {
    expect(toLocalPath('file:///tmp/a%20b.csv')).toBe('/tmp/a b.csv')
    expect(toLocalPath('file:///tmp\\out\\a.csv')).toBe('/tmp/out/a.csv')
    expect(toLocalPath('tmp/a.csv')).toBeNull()
    expect(toLocalPath('//host/share.csv')).toBeNull()
  })

  it('never names a file on another computer', () => {
    const base = 'http://127.0.0.1:9100'
    for (const path of [
      '/\\host/share/x.png',
      '\\\\host\\share\\x.png',
      'file:////host/share/x.png',
      'file:///%5Chost/share/x.png',
      'file:///\\host/share/x.png',
    ]) {
      expect(toLocalPath(path)).toBeNull()
      expect(findTextPreviewTargets(`See ${path} or \`${path}\`.`)).toEqual([])
      expect(findTextPreviewTargets(`![x](${path})`)).toEqual([])
      expect(resolveLocalHref(path, base)).toBe(path)
    }
  })

  it('finds local paths in links and leaves web addresses alone', () => {
    expect(localPathFromHref('/Users/me/notes.txt')).toBe('/Users/me/notes.txt')
    expect(localPathFromHref('/Users/me/my%20notes.txt')).toBe(
      '/Users/me/my notes.txt',
    )
    expect(localPathFromHref('file:///Users/me/out/page.html')).toBe(
      '/Users/me/out/page.html',
    )
    expect(localPathFromHref('C:\\out\\run.log')).toBe('C:\\out\\run.log')
    expect(localPathFromHref('C:%5Cout%5Crun.log')).toBe('C:\\out\\run.log')
    expect(localPathFromHref('https://example.com/notes.txt')).toBeNull()
    expect(localPathFromHref('notes.txt')).toBeNull()
    expect(localPathFromHref('/api/routes')).toBeNull()
    expect(localPathFromHref('/docs/getting-started')).toBeNull()
    expect(localPathFromHref('//host/share/x.txt')).toBeNull()
  })

  it('tells an openable file from a refusal by the server', async () => {
    const original = globalThis.fetch
    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: 'Only files in the agent output folder can be opened',
          }),
          {
            status: 403,
            headers: { 'content-type': 'application/json' },
          },
        )) as unknown as typeof fetch
      expect(
        await checkLocalFile('http://127.0.0.1:9100/files/raw?path=%2Fx.pdf'),
      ).toEqual({ available: false, missing: false })
      globalThis.fetch = (async () =>
        new Response('bytes', { status: 200 })) as unknown as typeof fetch
      expect(
        await checkLocalFile('http://127.0.0.1:9100/files/raw?path=%2Fx.pdf'),
      ).toEqual({ available: true })
    } finally {
      globalThis.fetch = original
    }
  })

  it('treats any 404 answer as a missing file, whatever its error text', async () => {
    const original = globalThis.fetch
    try {
      for (const error of ['File not found', 'ENOENT: no such file']) {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify({ error }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch
        expect(
          await checkLocalFile('http://127.0.0.1:9100/files/raw?path=%2Fx.pdf'),
        ).toEqual({ available: false, missing: true })
      }
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Server error' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch
      expect(
        await checkLocalFile('http://127.0.0.1:9100/files/raw?path=%2Fx.pdf'),
      ).toEqual({ available: false, missing: false })
    } finally {
      globalThis.fetch = original
    }
  })
})

describe('parseDelimited', () => {
  it('handles quotes, escaped quotes, separators and newlines in fields', () => {
    expect(
      parseDelimited('name,note\r\n"Smith, J","said ""hi""\nthen left"\nx,y'),
    ).toEqual([
      ['name', 'note'],
      ['Smith, J', 'said "hi"\nthen left'],
      ['x', 'y'],
    ])
  })

  it('parses TSV and stops at the row cap', () => {
    expect(parseDelimited('a\tb\n1\t2\n3\t4\n', '\t', 2)).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
  })
})

describe('data URL blobs', () => {
  const b64 = (text: string) => Buffer.from(text).toString('base64')

  it('frames only real PDF bytes, always typed application/pdf', async () => {
    const pdf = pdfBlobFromDataUrl(
      `data:application/pdf;base64,${b64('%PDF-1.7\n...')}`,
    )
    expect(pdf?.type).toBe('application/pdf')
    expect(await pdf?.text()).toStartWith('%PDF-')
    // A *.pdf part whose data is HTML is never framed.
    expect(
      pdfBlobFromDataUrl(
        `data:text/html;base64,${b64('<script>alert(1)</script>')}`,
      ),
    ).toBeNull()
    expect(
      pdfBlobFromDataUrl(
        `data:application/pdf;base64,${b64('<html>not a pdf</html>')}`,
      ),
    ).toBeNull()
  })

  it('opens attachments with an inert type', () => {
    expect(
      openableBlobFromDataUrl(`data:image/png;base64,${b64('png')}`)?.type,
    ).toBe('image/png')
    expect(
      openableBlobFromDataUrl(`data:text/csv;base64,${b64('a,b')}`)?.type,
    ).toBe('text/plain;charset=utf-8')
    expect(
      openableBlobFromDataUrl(`data:text/html;base64,${b64('<b>x</b>')}`)?.type,
    ).toBe('application/octet-stream')
    expect(
      openableBlobFromDataUrl(`data:image/svg+xml;base64,${b64('<svg/>')}`)
        ?.type,
    ).toBe('application/octet-stream')
    expect(openableBlobFromDataUrl('not a data url')).toBeNull()
  })

  it('decodes base64 and percent-encoded data URLs', () => {
    const decoded = decodeDataUrl('data:text/plain,hello%20world')
    expect(decoded?.mediaType).toBe('text/plain')
    expect(new TextDecoder().decode(decoded?.bytes)).toBe('hello world')
    expect(isPdfBytes(new TextEncoder().encode('%PDF-1.4'))).toBe(true)
    expect(isPdfBytes(new TextEncoder().encode('%PD'))).toBe(false)
  })

  it('finds no files in a message of an older version, without parts', () => {
    const message = { id: 'old', role: 'user' } as unknown as UIMessage
    expect(findFilePartTargets(message)).toEqual([])
  })
})
