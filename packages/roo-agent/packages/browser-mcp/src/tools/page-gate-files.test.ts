import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { FileReceiver } from './file-receiver'
import { executeTool } from './framework'
import { type PageGate, PageGateRefusal } from './page-gate'
import { BROWSER_TOOLS } from './registry'
import { run } from './run'

const FILE = import.meta.path
const SHOP = 'garden-shop.example'
const UPLOADS = 'upload.example'

interface FakeFrame {
  id: string
  url: string
  /** For one without an address: whose it is; 'null' if it is sandboxed. */
  origin?: string
  /** It has a process, and so a session, of its own. */
  separate?: boolean
  /** Its upload field is not in the page: a script made it for the button. */
  loose?: boolean
}

const PAGE: FakeFrame = { id: 'target-1', url: `https://${SHOP}/order` }

/**
 * One page with frames. Element n is in frame n (0 is the page itself), and
 * ref `en` names it; a click on ref `bn` opens the chooser of element n.
 */
function fakeBrowser(frames: FakeFrame[] = [], page = PAGE) {
  const all = [page, ...frames]
  let loads = 0
  const uploads: { session: string; files: string[] }[] = []
  const events: string[] = []
  /** Elements whose document the page or frame has left behind. */
  const gone = new Set<number>()
  const sessionOf = (index: number) =>
    all[index].separate ? all[index].id : 'session-1'

  const command = async (
    method: string,
    params: Record<string, unknown> = {},
    sessionId = '',
  ): Promise<unknown> => {
    const separate = all.find(({ id }) => id === sessionId)
    const [root, ...children] = separate
      ? [separate]
      : all.filter((frame) => !frame.separate)
    const frameOf = ({ id, url }: FakeFrame) => ({
      frame: { id, url, loaderId: `load-${loads}` },
    })
    switch (method) {
      case 'Page.getFrameTree':
        return {
          frameTree: { ...frameOf(root), childFrames: children.map(frameOf) },
        }
      case 'Page.createIsolatedWorld':
        return {
          executionContextId: all.findIndex(({ id }) => id === params.frameId),
        }
      case 'Runtime.evaluate':
        // Only the world of our own is safe from the page's scripts.
        return { result: { value: all[Number(params.contextId)].origin } }
      case 'Target.getTargets':
        return {
          targetInfos: all
            .filter((frame) => frame.separate)
            .map(({ id, url }) => ({
              type: 'iframe',
              targetId: id,
              url,
              parentFrameId: page.id,
            })),
        }
      case 'Target.getTargetInfo':
        return {
          targetInfo: separate
            ? { type: 'iframe', targetId: separate.id, url: separate.url }
            : { type: 'page', targetId: page.id, url: page.url },
        }
      case 'Page.getNavigationHistory':
        return { currentIndex: 0, entries: [{ id: 0, url: page.url }] }
      case 'DOMSnapshot.captureSnapshot':
        return {
          strings: all.map(({ id }) => id),
          documents: all.flatMap((frame, index) =>
            !frame.loose && (frame === root || children.includes(frame))
              ? [{ frameId: index, nodes: { backendNodeId: [index] } }]
              : [],
          ),
        }
      case 'DOM.describeNode':
        if (params.backendNodeId === '50') {
          return { node: { backendNodeId: 50, nodeName: 'IFRAME' } }
        }
        // A holder for dropped files is made in the document of the target.
        return {
          node: {
            backendNodeId: Number.parseInt(
              String(params.nodeId ?? params.objectId),
              10,
            ),
          },
        }
      case 'DOM.resolveNode': {
        const { backendNodeId, executionContextId = backendNodeId } = params
        if (gone.has(Number(backendNodeId))) throw new Error('No node')
        // An element of another document can be looked at from this one.
        return {
          object: { objectId: `${backendNodeId}@${executionContextId}` },
        }
      }
      case 'DOM.getContentQuads':
        return { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] }
      case 'DOM.getNodeForLocation':
        // A point from x=100 on is over that frame's element (x=101: frame 1).
        // As text, because no real element has the number 0.
        return {
          backendNodeId:
            Number(params.x) >= 100 ? String(Number(params.x) - 100) : 99,
        }
      case 'Runtime.callFunctionOn':
        if (String(params.functionDeclaration).includes('ownerDocument===')) {
          const [element, world] = String(params.objectId).split('@')
          return { result: { value: element === world } }
        }
        return params.returnByValue
          ? { result: { value: { files: 1, types: ['Files'] } } }
          : { result: { objectId: params.objectId } }
      case 'DOM.setFileInputFiles':
        // The browser says nothing about a field that is gone.
        if (gone.has(Number(params.backendNodeId))) return {}
        uploads.push({ session: sessionId, files: params.files as string[] })
        return {}
      case 'Input.dispatchDragEvent': {
        const { files = [] } = params.data as { files?: string[] }
        if (files.length > 0) uploads.push({ session: sessionId, files })
        return {}
      }
    }
    return {}
  }
  const api = (sessionId: string) =>
    new Proxy(
      {},
      {
        get: (_, domain) =>
          typeof domain === 'string' && /^[A-Z]/.test(domain)
            ? new Proxy(
                {},
                {
                  get: (_, name) => (params?: Record<string, unknown>) =>
                    command(`${domain}.${String(name)}`, params, sessionId),
                },
              )
            : undefined,
      },
    )

  let chooser: { pageId: number; backendNodeId: number } | undefined
  let armed = false
  const pageUi = {
    supported: true,
    pendingFileChooser: () => chooser,
    takeFileChooser: () => {
      const taken = chooser
      chooser = undefined
      return taken
    },
    onFileChooser: () => () => {},
    isChooserArmed: () => armed,
    setChooserArmed: (_pageId: number, on: boolean) => {
      armed = on
    },
    pendingDialog: () => undefined,
    onDialog: () => () => {},
    popupsSince: () => [],
  }
  const info = { pageId: 1, targetId: page.id, tabId: 101, url: page.url }
  const session = {
    pageUi,
    pages: {
      list: async () => [info],
      getInfo: () => info,
      getInfoByTarget: (id: string) => (id === page.id ? info : undefined),
      getSession: async () => ({
        sessionId: 'session-1',
        session: api('session-1'),
      }),
    },
    observe: () => ({
      resolveRef: async (ref: string) => {
        const index = Number(ref.slice(1))
        return { session: api(sessionOf(index)), backendNodeId: index }
      },
      frameSession: async (id: string) => api(id),
      ownFrameIds: () =>
        all.filter((frame) => frame.separate).map((frame) => frame.id),
      ownFrameSession: (frameId: string) => {
        const frame = all.find((each) => each.separate && each.id === frameId)
        return frame ? api(frame.id) : undefined
      },
      frameSessionById: (sessionId: string) =>
        all.some((frame) => frame.separate && frame.id === sessionId)
          ? api(sessionId)
          : undefined,
    }),
    input: () => ({
      click: async (ref: string) => {
        events.push(`click ${ref}`)
        chooser = { pageId: 1, backendNodeId: Number(ref.slice(1)) }
      },
      uploadFile: async (ref: string, files: string[]) => {
        uploads.push({ session: sessionOf(Number(ref.slice(1))), files })
      },
      focusedNode: async () => ({
        session: api(sessionOf(1)),
        backendNodeId: 1,
      }),
    }),
    connection: { rawSend: command },
    cdp: command,
  } as unknown as BrowserSession
  return {
    session,
    uploads,
    events,
    chooser: () => ({ waiting: chooser !== undefined, armed }),
    /** The page or its frame goes on to another address. */
    move(index: number, url: string) {
      loads += 1
      gone.add(index)
      all[index].url = url
      if (index === 0) info.url = url
    },
  }
}

/** Remembers who would get the files; `yes` allows it. */
function fakeGate(
  yes: boolean,
  onAsk: () => void = () => {},
  /** The real path of a file by the time of the yes. */
  realPath: (file: string) => string = (file) => file,
) {
  const asked: { files: readonly string[]; to: FileReceiver }[] = []
  const gate: PageGate = {
    guards: () => false,
    admit: async () => undefined,
    admitCode: async () => undefined,
    admitShown: async () => ({ refused: [] }),
    admitFiles: async (files, { receiver }) => {
      asked.push({ files, to: receiver })
      onAsk()
      if (!yes) throw new PageGateRefusal('no to sending')
      return { files: files.map(realPath) }
    },
  }
  return { gate, asked }
}

function toolNamed(name: string) {
  const tool = BROWSER_TOOLS.find((candidate) => candidate.name === name)
  if (!tool) throw new Error(`no ${name} tool`)
  return tool
}

const textOf = (result: { content: unknown[] }) =>
  JSON.stringify(result.content)

/** A call of each tool that sends `files` to the element in frame `index`. */
const WAYS: [
  string,
  (index: number, files: string[]) => Record<string, unknown>,
][] = [
  ['upload', (index, files) => ({ page: 1, ref: `e${index}`, files })],
  ['drop', (index, files) => ({ page: 1, ref: `e${index}`, files })],
  [
    'file_chooser',
    (index, files) => ({ action: 'open', page: 1, ref: `b${index}`, files }),
  ],
]

describe('page gate for files', () => {
  it('knows every tool that takes files', () => {
    const takers = BROWSER_TOOLS.filter((tool) => 'files' in tool.input.shape)
    expect(takers.map((tool) => tool.name).sort()).toEqual(
      WAYS.map(([name]) => name).sort(),
    )
  })

  it('sends nothing before a yes', async () => {
    for (const [name, args] of WAYS) {
      const files = [FILE, `${import.meta.dir}/page-gate.ts`]
      const browser = fakeBrowser()
      const no = fakeGate(false)
      const refused = await executeTool(toolNamed(name), args(0, files), {
        session: browser.session,
        pageGate: no.gate,
      })
      expect(textOf(refused), name).toContain('no to sending')
      expect(browser.uploads, name).toEqual([])
      // One question for all of them.
      expect(no.asked, name).toEqual([
        { files, to: { site: SHOP, document: 'target-1 load-0' } },
      ])
      // The user's own next click must get the normal picker.
      expect(browser.chooser(), name).toEqual({ waiting: false, armed: false })

      const yes = fakeGate(true)
      const sent = await executeTool(toolNamed(name), args(0, files), {
        session: browser.session,
        pageGate: yes.gate,
      })
      expect(sent.isError, name).toBeFalsy()
      expect(browser.uploads.length, name).toBeGreaterThan(0)
      for (const { to } of yes.asked) expect(to.site, name).toBe(SHOP)
    }
  })

  it('names the site of the frame that gets the file', async () => {
    const sandboxed = { origin: 'null' }
    for (const [frame, expected] of [
      [
        { url: `https://${UPLOADS}/form`, separate: true },
        { site: UPLOADS, inside: SHOP },
      ],
      [{ url: `https://${UPLOADS}/form` }, { site: UPLOADS, inside: SHOP }],
      [{ url: `https://${SHOP}/form` }, { site: SHOP }],
      [{ url: 'about:srcdoc', origin: `https://${SHOP}` }, { site: SHOP }],
      [{ url: 'about:srcdoc', ...sandboxed }, { inside: SHOP }],
      [
        { url: 'data:text/html,x', separate: true, ...sandboxed },
        { inside: SHOP },
      ],
    ] as const) {
      const id = 'frame-1'
      for (const [name, args] of WAYS) {
        // The browser reports choosers for the page's own process only.
        if (name === 'file_chooser' && 'separate' in frame) continue
        const browser = fakeBrowser([{ id, ...frame }])
        const { gate, asked } = fakeGate(false)
        await executeTool(toolNamed(name), args(1, [FILE]), {
          session: browser.session,
          pageGate: gate,
        })
        const label = `${name} ${JSON.stringify(frame)}`
        expect(asked[0]?.to, label).toEqual({
          ...expected,
          document: `${id} load-0`,
        })
        expect(browser.uploads, label).toEqual([])
      }
    }
  })

  it('names the page when the field is in the page, whatever it frames', async () => {
    const browser = fakeBrowser([
      { id: 'frame-1', url: `https://${UPLOADS}/` },
      { id: 'frame-2', url: 'https://ads.example/', separate: true },
    ])
    for (const [name, args] of WAYS) {
      const { gate, asked } = fakeGate(false)
      await executeTool(toolNamed(name), args(0, [FILE]), {
        session: browser.session,
        pageGate: gate,
      })
      expect(asked[0]?.to, name).toEqual({
        site: SHOP,
        document: 'target-1 load-0',
      })
    }
  })

  it('names the site under the point that files are dropped on', async () => {
    const frames = [
      { id: 'frame-1', url: `https://${UPLOADS}/` },
      { id: 'frame-2', url: 'https://ads.example/', separate: true },
    ]
    const droppedAt = async (x: number) => {
      const browser = fakeBrowser(frames)
      const { gate, asked } = fakeGate(false)
      const result = await executeTool(
        toolNamed('drop'),
        { page: 1, x, y: 5, files: [FILE] },
        { session: browser.session, pageGate: gate },
      )
      expect(browser.uploads).toEqual([])
      return { to: asked[0]?.to, text: textOf(result) }
    }
    expect((await droppedAt(100)).to).toEqual({
      site: SHOP,
      document: 'target-1 load-0',
    })
    expect((await droppedAt(101)).to).toEqual({
      site: UPLOADS,
      inside: SHOP,
      document: 'frame-1 load-0',
    })
    const other = await droppedAt(150)
    expect(other.to).toBeUndefined()
    expect(other.text).toContain('frame of another website')
  })

  it('names the page whose button uses a field outside of it', async () => {
    const frames = [
      { id: 'frame-1', url: `https://${SHOP}/chat`, loose: true },
      { id: 'frame-2', url: `https://${UPLOADS}/form`, loose: true },
    ]
    for (const [index, expected] of [
      [0, { site: SHOP, document: 'target-1 load-0' }],
      [1, { site: SHOP, document: 'frame-1 load-0' }],
      [2, { site: UPLOADS, inside: SHOP, document: 'frame-2 load-0' }],
    ] as const) {
      for (const [name, args] of WAYS) {
        const browser = fakeBrowser(frames, { ...PAGE, loose: true })
        const { gate, asked } = fakeGate(false)
        await executeTool(toolNamed(name), args(index, [FILE]), {
          session: browser.session,
          pageGate: gate,
        })
        expect(asked[0]?.to, `${name} ${index}`).toEqual(expected)
      }
    }
  })

  it('says that nothing was sent when the frame has moved on', async () => {
    for (const url of ['https://other.example/', `https://${UPLOADS}/next`]) {
      for (const [name, args] of WAYS) {
        const browser = fakeBrowser([
          { id: 'frame-1', url: `https://${UPLOADS}/` },
        ])
        const { gate, asked } = fakeGate(true, () => browser.move(1, url))
        const result = await executeTool(toolNamed(name), args(1, [FILE]), {
          session: browser.session,
          pageGate: gate,
        })
        expect(result.isError, name).toBe(true)
        expect(textOf(result), name).toContain('Nothing was uploaded')
        expect(asked, name).toHaveLength(1)
        expect(browser.uploads, name).toEqual([])
      }
    }
  })

  it('says so without a gate as well', async () => {
    const browser = fakeBrowser([{ id: 'frame-1', url: `https://${UPLOADS}/` }])
    await browser.session.input(1).click('b1')
    browser.move(1, 'https://other.example/')
    const chosen = await executeTool(
      toolNamed('file_chooser'),
      { action: 'choose', page: 1, file: FILE },
      { session: browser.session },
    )
    expect(chosen.isError).toBe(true)
    expect(textOf(chosen)).toContain('nothing was sent')
    expect(browser.uploads).toEqual([])
  })

  it('sends the file that was allowed, not what a link leads to', async () => {
    const real = `${import.meta.dir}/page-gate.ts`
    const put = `{ files: ['${FILE}'], backendNodeId: 0 }`
    const drag = `{ type: 'drop', data: { files: ['${FILE}'] } }`
    const calls = [
      ...WAYS.map(
        ([name, args]) => [toolNamed(name), args(0, [FILE])] as const,
      ),
      ...[
        `await browser.input(1).uploadFile('e0', ['${FILE}'])`,
        `await browser.cdp('DOM.setFileInputFiles', ${put}, 'session-1')`,
        `await browser.connection.rawSend('DOM.setFileInputFiles', ${put}, 'session-1')`,
        `const { session } = await browser.pages.getSession(1); await session.DOM.setFileInputFiles(${put})`,
        `await browser.cdp('Input.dispatchDragEvent', ${drag}, 'session-1')`,
      ].map((code) => [run, { code }] as const),
    ]
    for (const [tool, args] of calls) {
      const browser = fakeBrowser()
      const { gate } = fakeGate(
        true,
        () => {},
        () => real,
      )
      const result = await executeTool(tool, args, {
        session: browser.session,
        pageGate: gate,
      })
      const label = `${tool.name} ${JSON.stringify(args)}`
      expect(result.isError, label).toBeFalsy()
      expect(browser.uploads.length, label).toBeGreaterThan(0)
      for (const { files } of browser.uploads) {
        expect(files, label).toEqual([real])
      }
    }
  })

  it('keeps the chooser an earlier click opened after a no', async () => {
    const browser = fakeBrowser()
    await browser.session.input(1).click('b0')
    const chosen = await executeTool(
      toolNamed('file_chooser'),
      { action: 'choose', page: 1, file: FILE },
      { session: browser.session, pageGate: fakeGate(false).gate },
    )
    expect(textOf(chosen)).toContain('no to sending')
    expect(browser.chooser().waiting).toBe(true)
  })

  it('sends nothing when the page does not say who gets it', async () => {
    const browser = fakeBrowser()
    const { gate, asked } = fakeGate(true)
    const { session } = browser
    const { getSession } = session.pages
    session.pages.getSession = (async () => {
      const page = await getSession.call(session.pages, 1)
      const getFrameTree = async () => {
        throw new Error('no answer')
      }
      const { getNavigationHistory } = page.session.Page
      return {
        ...page,
        session: { Page: { getFrameTree, getNavigationHistory } },
      }
    }) as never
    const result = await executeTool(
      toolNamed('upload'),
      { page: 1, ref: 'e0', file: FILE },
      { session, pageGate: gate },
    )
    expect(textOf(result)).toContain('did not say which website')
    expect(asked).toEqual([])
    expect(browser.uploads).toEqual([])
  })

  it('does not ask about files that are not there', async () => {
    for (const [name, args] of WAYS) {
      const { gate, asked } = fakeGate(false)
      const result = await executeTool(
        toolNamed(name),
        args(0, ['/no/such/file.pdf']),
        { session: fakeBrowser().session, pageGate: gate },
      )
      expect(textOf(result), name).toContain('not found on this computer')
      expect(asked, name).toEqual([])
    }
  })

  it('asks before a script hands local files to a page or a frame', async () => {
    const put = `{ files: ['${FILE}'], backendNodeId: 1 }`
    const drag = `{ type: 'drop', data: { files: ['${FILE}'] } }`
    const page = { site: SHOP }
    const frame = { site: UPLOADS, inside: SHOP }
    const separate = { site: UPLOADS, inside: null }
    const unknown = { inside: SHOP }
    for (const [code, own, to] of [
      [`await browser.input(1).uploadFile('e0', ['${FILE}'])`, false, page],
      [`await browser.input(1).uploadFile('e1', ['${FILE}'])`, false, frame],
      [`await browser.input(1).uploadFile('e1', ['${FILE}'])`, true, frame],
      [
        `await browser.cdp('DOM.setFileInputFiles', ${put}, 'session-1')`,
        false,
        frame,
      ],
      [
        `await browser.connection.rawSend('DOM.setFileInputFiles', ${put}, 'frame-1')`,
        true,
        separate,
      ],
      [
        `const { session } = await browser.pages.getSession(1); await session.DOM.setFileInputFiles(${put})`,
        false,
        frame,
      ],
      ...[
        `const session = await browser.observe(1).frameSession('frame-1')`,
        `const { session } = await browser.observe(1).resolveRef('e1')`,
        `const { session } = await browser.input(1).focusedNode()`,
      ].map(
        (found) =>
          [
            `${found}; await session.DOM.setFileInputFiles(${put})`,
            true,
            frame,
          ] as const,
      ),
      // The browser takes the first name of an element, so that one counts.
      [
        `await browser.cdp('DOM.setFileInputFiles', { files: ['${FILE}'], nodeId: 1, backendNodeId: 0 }, 'session-1')`,
        false,
        frame,
      ],
      // Where a drag ends is only certain in a page without frames.
      [
        `await browser.cdp('Input.dispatchDragEvent', ${drag}, 'session-1')`,
        false,
        unknown,
      ],
      [
        `await browser.cdp('Input.dispatchDragEvent', ${drag}, 'session-1')`,
        true,
        unknown,
      ],
      [
        `await browser.cdp('Input.dispatchDragEvent', ${drag}, 'session-1')`,
        undefined,
        page,
      ],
    ] as const) {
      const browser = fakeBrowser(
        own === undefined
          ? []
          : [{ id: 'frame-1', url: `https://${UPLOADS}/`, separate: own }],
      )
      const label = `${code} ${own}`
      const no = fakeGate(false)
      const refused = await executeTool(
        run,
        { code },
        { session: browser.session, pageGate: no.gate },
      )
      expect(textOf(refused), label).toContain('no to sending')
      const { document, ...rest } = no.asked[0].to
      expect(rest, label).toEqual(to)
      expect(document, label).toBeTruthy()
      expect(browser.uploads, label).toEqual([])

      await executeTool(
        run,
        { code },
        { session: browser.session, pageGate: fakeGate(true).gate },
      )
      expect(browser.uploads, label).toHaveLength(1)
    }
  })
})
