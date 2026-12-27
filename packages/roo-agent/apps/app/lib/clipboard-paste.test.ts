import { describe, expect, it } from 'bun:test'
import { MAX_ATTACHMENT_BYTES } from './attachments'
import {
  type ClipboardLike,
  createPictureLoader,
  handleClipboardPaste,
  isBlockedPictureHost,
  loadPictureAsFile,
  pictureDimensions,
} from './clipboard-paste'

const SERVER = 'http://127.0.0.1:9999'

function pngBytes(width = 64, height = 48): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

function jpegBytes(width = 64, height = 48): Uint8Array<ArrayBuffer> {
  // SOI, SOF0 (length 17, precision 8, width/height), EOI
  const bytes = new Uint8Array(20)
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08], 0)
  const view = new DataView(bytes.buffer)
  view.setUint16(7, height)
  view.setUint16(9, width)
  bytes.set([0xff, 0xd9], 18)
  return bytes
}

function gifBytes(width = 64, height = 48): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(10)
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0)
  const view = new DataView(bytes.buffer)
  view.setUint16(6, width, true)
  view.setUint16(8, height, true)
  return bytes
}

function webpBytes(width = 64, height = 48): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(30)
  bytes.set([0x52, 0x49, 0x46, 0x46], 0)
  bytes.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58], 8)
  const w = width - 1
  const h = height - 1
  bytes[24] = w & 0xff
  bytes[25] = (w >> 8) & 0xff
  bytes[26] = (w >> 16) & 0xff
  bytes[27] = h & 0xff
  bytes[28] = (h >> 8) & 0xff
  bytes[29] = (h >> 16) & 0xff
  return bytes
}

function dataPng(width = 64, height = 48): string {
  return `data:image/png;base64,${Buffer.from(pngBytes(width, height)).toString('base64')}`
}

function clipboard(input: {
  text?: string
  html?: string
  files?: File[]
  items?: Array<{ kind: string; getAsFile: () => File | null }>
}): ClipboardLike {
  return {
    files: input.files ?? [],
    items: input.items,
    getData: (type: string) => {
      if (type === 'text/plain') return input.text ?? ''
      if (type === 'text/html') return input.html ?? ''
      return ''
    },
  }
}

const picture = (name = 'render.png') =>
  new File(['png'], name, { type: 'image/png' })

function fakeFetch(
  respond: (url: string) => Response | Promise<Response> = (url) => {
    const name = new URL(url).searchParams.get('url') ?? ''
    const bytes = pngBytes()
    return new Response(bytes, {
      headers: {
        'content-type': 'image/png',
        'content-length': String(bytes.length),
        'x-name': name,
      },
    })
  },
) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    return await respond(url)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

function loaderFor(respond?: (url: string) => Response | Promise<Response>) {
  const { fetchImpl, calls } = fakeFetch(respond)
  const loadPicture = createPictureLoader({
    fetchImpl,
    serverUrl: async () => SERVER,
    timeoutMs: 1000,
  })
  return { loadPicture, calls }
}

describe('pictures in the clipboard', () => {
  it('keeps plain text plain', async () => {
    const attached: File[][] = []
    const errors: string[] = []
    const result = handleClipboardPaste(clipboard({ text: 'hello' }), {
      attach: (files) => attached.push(files),
      onError: (message) => errors.push(message),
    })
    expect(result.preventDefault).toBe(false)
    expect(result.pending).toBe(false)
    await result.done
    expect(attached).toEqual([])
    expect(errors).toEqual([])
  })

  it('keeps HTML text only when Word, Excel or Numbers adds a rendering', async () => {
    for (const html of [
      '<table><tr><td>Name</td><td>Price</td></tr></table>',
      '<p class="MsoNormal">Hello <b>world</b></p>',
      '<html><body><!--StartFragment--><p>Total: 4</p><!--EndFragment--></body></html>',
      '<style>img { width: 10px }</style><!-- <img src="file:///tmp/render.png"> --><p>Cells</p>',
    ]) {
      const attached: File[][] = []
      const errors: string[] = []
      const result = handleClipboardPaste(
        clipboard({
          text: 'Name\tPrice',
          html,
          files: [picture()],
        }),
        {
          attach: (files) => attached.push(files),
          onError: (message) => errors.push(message),
        },
      )
      expect(result.preventDefault).toBe(false)
      await result.done
      expect(attached).toEqual([])
      expect(errors).toEqual([])
    }
  })

  it('attaches a picture copied alone, as before', async () => {
    const attached: File[][] = []
    const result = handleClipboardPaste(
      clipboard({ files: [picture('shot.png')] }),
      { attach: (files) => attached.push(files) },
    )
    expect(result.preventDefault).toBe(true)
    await result.done
    expect(attached.flat().map((file) => file.name)).toEqual(['shot.png'])
  })

  it('keeps a clipboard image copied alone without loading its HTML address', async () => {
    const attached: File[][] = []
    const { loadPicture, calls } = loaderFor()
    const result = handleClipboardPaste(
      clipboard({
        files: [picture('shot.png')],
        html: '<meta charset="utf-8"><img src="https://example.com/shot.png" width="400" height="300">',
      }),
      { loadPicture, attach: (files) => attached.push(files) },
    )
    expect(result.preventDefault).toBe(true)
    await result.done
    expect(calls).toEqual([])
    expect(attached.flat().map((file) => file.name)).toEqual(['shot.png'])
  })

  it('loads one web picture copied alone from its address', async () => {
    const attached: File[][] = []
    const { loadPicture, calls } = loaderFor()
    const result = handleClipboardPaste(
      clipboard({
        html: '<img src="https://example.com/cat.png">',
      }),
      { loadPicture, attach: (files) => attached.push(files) },
    )
    expect(result.preventDefault).toBe(true)
    await result.done
    expect(attached.flat().map((file) => file.name)).toEqual(['cat.png'])
    expect(attached.flat()[0]?.type).toBe('image/png')
    expect(calls).toHaveLength(1)
  })

  it('keeps the text at the caret and loads two web pictures together, in page order', async () => {
    const attached: File[][] = []
    const errors: string[] = []
    const loaded: string[] = []
    let active = 0
    let mostAtOnce = 0
    const result = handleClipboardPaste(
      clipboard({
        text: 'Compare these',
        html: '<p>Compare these</p><img src="https://example.com/first.png"><img src="https://example.com/second.png">',
      }),
      {
        loadPicture: async (src) => {
          loaded.push(src)
          active += 1
          mostAtOnce = Math.max(mostAtOnce, active)
          // The second one arrives first.
          await new Promise((resolve) =>
            setTimeout(resolve, src.endsWith('first.png') ? 10 : 1),
          )
          active -= 1
          return new File(
            ['png'],
            new URL(src).pathname.split('/').pop() ?? '',
            {
              type: 'image/png',
            },
          )
        },
        attach: (files) => attached.push(files),
        onError: (message) => errors.push(message),
      },
    )
    expect(result.preventDefault).toBe(false)
    expect(result.pending).toBe(true)
    await result.done
    expect(mostAtOnce).toBe(2)
    expect(loaded).toEqual([
      'https://example.com/first.png',
      'https://example.com/second.png',
    ])
    expect(attached.flat().map((file) => file.name)).toEqual([
      'first.png',
      'second.png',
    ])
    expect(errors).toEqual([])
  })

  it('gives all pictures of a paste one time limit and keeps those in time', async () => {
    const attached: File[][] = []
    const errors: string[] = []
    const aborted: string[] = []
    const result = handleClipboardPaste(
      clipboard({
        text: 'hello',
        html: '<p>hello</p><img src="https://example.com/slow1.png"><img src="https://example.com/good.png"><img src="https://example.com/slow2.png">',
      }),
      {
        loadTimeoutMs: 60,
        loadPicture: (src, signal) => {
          if (src.endsWith('good.png'))
            return Promise.resolve(picture('good.png'))
          signal?.addEventListener('abort', () => aborted.push(src))
          return new Promise<File>(() => {})
        },
        attach: (files) => attached.push(files),
        onError: (message) => errors.push(message),
      },
    )
    expect(result.loadingPictures).toBe(true)
    await result.done
    expect(attached.flat().map((file) => file.name)).toEqual(['good.png'])
    expect(errors).toEqual([
      '"slow1.png" took too long to load.',
      '"slow2.png" took too long to load.',
    ])
    // One limit for both, not one after the other.
    expect(aborted).toHaveLength(2)
  }, 1_000)

  it('stops the request itself when the paste runs out of time', async () => {
    let stopped = false
    const errors: string[] = []
    const result = handleClipboardPaste(
      clipboard({
        text: 'hello',
        html: '<p>hello</p><img src="https://example.com/slow.png">',
      }),
      {
        loadTimeoutMs: 20,
        loadPicture: createPictureLoader({
          serverUrl: async () => SERVER,
          fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                stopped = true
                reject(new Error('aborted'))
              })
            })) as typeof fetch,
        }),
        attach: () => {},
        onError: (message) => errors.push(message),
      },
    )
    await result.done
    expect(stopped).toBe(true)
    expect(errors).toEqual(['"slow.png" took too long to load.'])
  }, 1_000)

  it('keeps reporting a blocked picture after attaching a good one', async () => {
    const attached: File[][] = []
    const errors: string[] = []
    const result = handleClipboardPaste(
      clipboard({
        text: 'hello',
        html: '<p>hello</p><img src="http://127.0.0.1/a.png"><img src="https://example.com/good.png">',
      }),
      {
        loadPicture: async (src) =>
          new File(['png'], new URL(src).pathname.split('/').pop() ?? '', {
            type: 'image/png',
          }),
        attach: (files) => attached.push(files),
        onError: (message) => errors.push(message),
      },
    )
    await result.done
    expect(attached.flat().map((file) => file.name)).toEqual(['good.png'])
    expect(errors).toEqual([
      'Pictures on this computer or your home network are not loaded.',
    ])
  })

  it('keeps attaching the remaining pictures when one attach fails', async () => {
    const attached: File[][] = []
    let attempts = 0
    const result = handleClipboardPaste(
      clipboard({
        text: 'hello',
        html: '<p>hello</p><img src="https://example.com/one.png"><img src="https://example.com/two.png">',
      }),
      {
        loadPicture: async (src) =>
          new File(['png'], new URL(src).pathname.split('/').pop() ?? '', {
            type: 'image/png',
          }),
        attach: (files) => {
          attempts += 1
          if (attempts === 1) return Promise.reject(new Error('busy'))
          attached.push(files)
        },
      },
    )
    await result.done
    expect(attempts).toBe(2)
    expect(attached.flat().map((file) => file.name)).toEqual(['two.png'])
  })

  it('says when a picture is still pending and waits for attaching it', async () => {
    let releaseAttach: () => void = () => {}
    const attached: File[][] = []
    const { loadPicture } = loaderFor(() =>
      Promise.resolve(
        new Response(pngBytes(), {
          headers: { 'content-type': 'image/png' },
        }),
      ),
    )
    const result = handleClipboardPaste(
      clipboard({
        text: 'Look',
        html: '<p>Look</p><img src="https://example.com/remote.png">',
      }),
      {
        loadPicture,
        attach: (files) => {
          attached.push(files)
          return new Promise<void>((resolve) => {
            releaseAttach = resolve
          })
        },
      },
    )
    expect(result.pending).toBe(true)
    expect(attached).toEqual([])
    while (attached.length === 0)
      await new Promise((resolve) => setTimeout(resolve, 0))
    let finished = false
    void result.done.then(() => {
      finished = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(finished).toBe(false)
    releaseAttach()
    await result.done
    expect(finished).toBe(true)
  })

  it('reads a data picture without loading anything from the network', async () => {
    const attached: File[][] = []
    const { loadPicture, calls } = loaderFor()
    const result = handleClipboardPaste(
      clipboard({
        text: 'here',
        html: `<p>here</p><img src="${dataPng()}">`,
      }),
      { loadPicture, attach: (files) => attached.push(files) },
    )
    expect(result.preventDefault).toBe(false)
    await result.done
    expect(calls).toEqual([])
    expect(attached.flat().map((file) => file.name)).toEqual(['image.png'])
    expect(attached.flat()[0]?.type).toBe('image/png')
  })

  it('leaves out hidden, tracking, emoji and icon pictures', async () => {
    const attached: File[][] = []
    const { loadPicture, calls } = loaderFor()
    const result = handleClipboardPaste(
      clipboard({
        text: 'hello',
        html: [
          '<p>hello</p>',
          '<img src="https://example.com/pixel.png" width="1" height="1">',
          '<img src="https://example.com/emoji.png" style="width: 16px; height: 16px">',
          '<img src="https://example.com/icon.png" width="24" height="24">',
          '<img src="https://example.com/hidden.png" style="display: none">',
          '<img src="https://example.com/hidden2.png" hidden>',
          '<img src="https://example.com/real.png" width="200" height="100">',
        ].join(''),
      }),
      { loadPicture, attach: (files) => attached.push(files) },
    )
    await result.done
    expect(
      calls.map((call) => new URL(call.url).searchParams.get('url')),
    ).toEqual(['https://example.com/real.png'])
    expect(attached.flat().map((file) => file.name)).toEqual(['real.png'])
  })

  it('keeps a picture whose description contains the word hidden', async () => {
    const attached: File[][] = []
    const { loadPicture } = loaderFor()
    const result = handleClipboardPaste(
      clipboard({
        text: 'hello',
        html: [
          '<p>hello</p>',
          '<img alt="The hidden temple" src="https://example.com/a.png">',
          `<img title='what is hidden' src="https://example.com/b.png">`,
          '<img alt="The hidden temple" hidden src="https://example.com/c.png">',
          '<img alt="x" hidden="" src="https://example.com/d.png">',
        ].join(''),
      }),
      { loadPicture, attach: (files) => attached.push(files) },
    )
    await result.done
    expect(attached.flat().map((file) => file.name)).toEqual(['a.png', 'b.png'])
  })

  it('does not load more pictures than the attachment count allows', async () => {
    const attached: File[][] = []
    const errors: string[] = []
    const { loadPicture, calls } = loaderFor()
    const pictures = Array.from(
      { length: 11 },
      (_, index) => `<img src="https://example.com/p${index}.png">`,
    ).join('')
    const result = handleClipboardPaste(
      clipboard({ text: 'many', html: `<p>many</p>${pictures}` }),
      {
        loadPicture,
        attach: (files) => attached.push(files),
        onError: (message) => errors.push(message),
      },
    )
    await result.done
    expect(calls).toHaveLength(10)
    expect(attached.flat()).toHaveLength(10)
    expect(errors).toEqual([
      'Only the first 10 of 11 files were attached (max 10).',
    ])
  })

  it('leaves out a tracking pixel whose size is only in its bytes', async () => {
    const attached: File[][] = []
    const { loadPicture, calls } = loaderFor(() => {
      const bytes = gifBytes(1, 1)
      return new Response(bytes, { headers: { 'content-type': 'image/gif' } })
    })
    const result = handleClipboardPaste(
      clipboard({
        text: 'hello',
        html: '<p>hello</p><img src="https://example.com/tracker.gif">',
      }),
      { loadPicture, attach: (files) => attached.push(files) },
    )
    await result.done
    expect(calls).toHaveLength(1)
    expect(attached).toEqual([])
  })
})

describe('Word picture links', () => {
  it('attaches Word copy of a single picture when nothing else was selected', async () => {
    const attached: File[][] = []
    const imageFile = picture('image.png')
    const result = handleClipboardPaste(
      clipboard({
        text: 'image.png',
        html: '<!--StartFragment--><img src="file:///C:/Users/me/AppData/image.png" width="300" height="200"><!--EndFragment-->',
        files: [imageFile],
      }),
      { attach: (files) => attached.push(files) },
    )
    expect(result.preventDefault).toBe(false)
    await result.done
    expect(attached.flat()).toEqual([imageFile])
  })

  it('keeps only the text when Word also copied text and a picture', async () => {
    const attached: File[][] = []
    const errors: string[] = []
    const result = handleClipboardPaste(
      clipboard({
        text: 'Our logo',
        html: '<p>Our logo <img src="file:///C:/Users/me/logo.png"></p>',
        files: [picture('render.png')],
      }),
      {
        attach: (files) => attached.push(files),
        onError: (message) => errors.push(message),
      },
    )
    await result.done
    expect(attached).toEqual([])
    expect(errors).toEqual([])
  })

  it('handles Word VML images the same way', async () => {
    const attached: File[][] = []
    const result = handleClipboardPaste(
      clipboard({
        text: 'Caption',
        html: '<p>Caption</p><v:shape><v:imagedata src="file:///C:/tmp/pic.png"></v:imagedata></v:shape>',
        files: [picture('render.png')],
      }),
      { attach: (files) => attached.push(files) },
    )
    await result.done
    expect(attached).toEqual([])
  })
})

describe('pictures that cannot be loaded', () => {
  it('refuses pictures on this computer, the home network and file:', async () => {
    const blocked = [
      'http://localhost/a.png',
      'http://localhost./a.png',
      'http://127.0.0.1/a.png',
      'http://127.8.9.10/a.png',
      'http://10.0.0.5/a.png',
      'http://192.168.1.2/a.png',
      'http://172.16.0.1/a.png',
      'http://172.31.255.255/a.png',
      'http://169.254.1.1/a.png',
      'http://[::1]/a.png',
      'http://[::ffff:127.0.0.1]/a.png',
      'http://[::ffff:7f00:1]/a.png',
      'http://[::ffff:0:7f00:1]/a.png',
      'http://[::7f00:1]/a.png',
      'http://[64:ff9b::7f00:1]/a.png',
      'http://[64:ff9b:1::7f00:1]/a.png',
      'http://[fc00::1]/a.png',
      'http://[fd12:3456::1]/a.png',
      'http://[fe80::1]/a.png',
      'http://2130706433/a.png',
      'http://0x7f000001/a.png',
      'http://0177.0.0.1/a.png',
      'http://127.1/a.png',
      'http://printer.local/a.png',
      'file:///C:/Users/me/a.png',
    ]
    for (const address of blocked) {
      const attached: File[][] = []
      const errors: string[] = []
      const { loadPicture, calls } = loaderFor()
      const result = handleClipboardPaste(
        clipboard({
          text: 'hello',
          html: `<p>hello</p><img src="${address}">`,
        }),
        {
          loadPicture,
          attach: (files) => attached.push(files),
          onError: (message) => errors.push(message),
        },
      )
      await result.done
      expect(calls).toEqual([])
      expect(attached).toEqual([])
      if (address.startsWith('file:')) {
        expect(errors).toEqual([])
      } else {
        expect(errors).toHaveLength(1)
      }
    }
    expect(isBlockedPictureHost('example.com')).toBe(false)
    expect(isBlockedPictureHost('8.8.8.8')).toBe(false)
    expect(isBlockedPictureHost('172.32.0.1')).toBe(false)
    expect(isBlockedPictureHost('[2606:4700::1111]')).toBe(false)
  })

  it('reports a picture that is too large and keeps the text', async () => {
    const attached: File[][] = []
    const errors: string[] = []
    const { loadPicture } = loaderFor(
      () =>
        new Response('', {
          headers: {
            'content-type': 'image/png',
            'content-length': String(MAX_ATTACHMENT_BYTES + 1),
          },
        }),
    )
    const result = handleClipboardPaste(
      clipboard({
        text: 'hello',
        html: '<p>hello</p><img src="https://example.com/huge.png">',
      }),
      {
        loadPicture,
        attach: (files) => attached.push(files),
        onError: (message) => errors.push(message),
      },
    )
    expect(result.preventDefault).toBe(false)
    await result.done
    expect(attached).toEqual([])
    expect(errors[0]).toContain('too large')
  })

  it('reports a failed load or a non-picture answer and keeps the other pictures', async () => {
    const attached: File[][] = []
    const errors: string[] = []
    const { loadPicture } = loaderFor((url) => {
      const target = new URL(url).searchParams.get('url')
      if (target?.endsWith('broken.png'))
        return new Response('no', { status: 502 })
      if (target?.endsWith('not-a-picture.png')) {
        return new Response('<html></html>', {
          headers: { 'content-type': 'text/html' },
        })
      }
      return new Response(pngBytes(), {
        headers: { 'content-type': 'image/png' },
      })
    })
    const result = handleClipboardPaste(
      clipboard({
        text: 'hello',
        html: [
          '<p>hello</p>',
          '<img src="https://example.com/broken.png">',
          '<img src="https://example.com/not-a-picture.png">',
          '<img src="https://example.com/good.png">',
        ].join(''),
      }),
      {
        loadPicture,
        attach: (files) => attached.push(files),
        onError: (message) => errors.push(message),
      },
    )
    expect(result.preventDefault).toBe(false)
    await result.done
    expect(attached.flat().map((file) => file.name)).toEqual(['good.png'])
    expect(errors).toHaveLength(2)
    expect(errors[0]).toContain('broken.png')
    expect(errors[1]).toContain('not-a-picture.png')
  })

  it('loads only real raster picture types', async () => {
    const attached: File[][] = []
    const errors: string[] = []
    const { loadPicture } = loaderFor(
      () =>
        new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
          headers: { 'content-type': 'image/svg+xml' },
        }),
    )
    const result = handleClipboardPaste(
      clipboard({
        text: 'hello',
        html: '<p>hello</p><img src="https://example.com/vector.svg">',
      }),
      {
        loadPicture,
        attach: (files) => attached.push(files),
        onError: (message) => errors.push(message),
      },
    )
    await result.done
    expect(attached).toEqual([])
    expect(errors).toHaveLength(1)
  })
})

describe('attachments switched off', () => {
  it('keeps text pasting and reports that attachments are not supported', async () => {
    const attached: File[][] = []
    let disabled = 0
    let loads = 0
    const result = handleClipboardPaste(
      clipboard({
        text: 'hello',
        html: `<p>hello</p><img src="${dataPng()}">`,
      }),
      {
        canAttach: false,
        attach: (files) => attached.push(files),
        loadPicture: async () => {
          loads += 1
          return picture()
        },
        onAttachDisabled: () => {
          disabled += 1
        },
      },
    )
    expect(result.preventDefault).toBe(false)
    await result.done
    expect(loads).toBe(0)
    expect(attached).toEqual([])
    expect(disabled).toBe(1)
  })

  it('prevents a picture-only paste from doing nothing silently when attachments are off', async () => {
    const attached: File[][] = []
    let disabled = 0
    const result = handleClipboardPaste(clipboard({ files: [picture()] }), {
      canAttach: false,
      attach: (files) => attached.push(files),
      onAttachDisabled: () => {
        disabled += 1
      },
    })
    expect(result.preventDefault).toBe(true)
    await result.done
    expect(attached).toEqual([])
    expect(disabled).toBe(1)
  })
})

describe('loading a web picture safely', () => {
  it('fetches through the local server without cookies or a referrer', async () => {
    const { fetchImpl, calls } = fakeFetch()
    const file = await loadPictureAsFile(
      'https://example.com/pics/cat.png?size=2',
      {
        fetchImpl,
        serverUrl: async () => SERVER,
      },
    )
    expect(file.name).toBe('cat.png')
    expect(file.type).toBe('image/png')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(
      `${SERVER}/files/picture?url=${encodeURIComponent('https://example.com/pics/cat.png?size=2')}`,
    )
    expect(calls[0]?.init.credentials).toBe('omit')
    expect(calls[0]?.init.referrerPolicy).toBe('no-referrer')
    expect(calls[0]?.init.redirect).toBe('error')
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal)
  })

  it('times out after the limit', async () => {
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      })
    }) as unknown as typeof fetch
    const loader = createPictureLoader({
      fetchImpl,
      serverUrl: async () => SERVER,
      timeoutMs: 20,
    })
    await expect(loader('https://example.com/slow.png')).rejects.toThrow(
      /took too long/,
    )
  })

  it('reads picture sizes from png, jpeg, gif and webp headers', () => {
    expect(pictureDimensions(pngBytes(120, 80))).toEqual({
      width: 120,
      height: 80,
    })
    expect(pictureDimensions(jpegBytes(120, 80))).toEqual({
      width: 120,
      height: 80,
    })
    expect(pictureDimensions(gifBytes(120, 80))).toEqual({
      width: 120,
      height: 80,
    })
    expect(pictureDimensions(webpBytes(120, 80))).toEqual({
      width: 120,
      height: 80,
    })
  })
})
