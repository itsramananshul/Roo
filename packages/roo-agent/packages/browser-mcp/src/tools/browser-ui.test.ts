import { describe, expect, it } from 'bun:test'
import type { CdpConnection } from '@roo/browser-core/core/connection'
import { PageUiTracker } from '@roo/browser-core/core/page-ui'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { act } from './act'
import { dialog } from './dialog'
import { downloads } from './downloads'
import { file_chooser } from './file-chooser'
import { executeTool, type ToolResult } from './framework'
import { decideAuth, http_auth } from './http-auth'
import { popups } from './popups'
import { read } from './read'
import { site_permissions } from './site-permissions'
import { snapshot } from './snapshot'
import { upload } from './upload'

/** Two files that exist: this test and the tool it tests. */
const FILE_A = import.meta.path
const FILE_B = `${import.meta.dir}/file-chooser.ts`

/**
 * A fake browser built around the real PageUiTracker: CDP events are emitted
 * by the test, commands are recorded, and `input().click` runs a per-test
 * scenario (open a dialog, a chooser, a popup...).
 */
type Handler = (params: unknown, sessionId?: string) => void

function fakeBrowser(
  options: {
    inputAttributes?: string[]
    frame?: { id: string; sessionId: string }
    frameInterceptError?: Error
  } = {},
) {
  const sessionHandlers = new Map<string, Handler[]>()
  const rootHandlers = new Map<string, Handler[]>()
  const calls: Array<{
    method: string
    params?: unknown
    page?: number
    frame?: boolean
  }> = []
  const add = (map: Map<string, Handler[]>, event: string, h: Handler) => {
    map.set(event, [...(map.get(event) ?? []), h])
    return () => {
      map.set(
        event,
        (map.get(event) ?? []).filter((x) => x !== h),
      )
    }
  }
  const connection = {
    connectionEpoch: () => 0,
    onSessionEvent: (event: string, h: Handler) =>
      add(sessionHandlers, event, h),
    session: (sessionId: string) =>
      options.frame && sessionId === options.frame.sessionId
        ? frameSession
        : pageSession,
    Target: {
      on: (event: string, h: Handler) =>
        add(rootHandlers, `Target.${event}`, h),
      setDiscoverTargets: async () => {},
    },
  } as unknown as CdpConnection
  const tracker = new PageUiTracker(connection)
  tracker.bindPage(1, 'S1', 'T1')

  const emitSession = (event: string, params: unknown, sid = 'S1') => {
    for (const h of sessionHandlers.get(event) ?? []) h(params, sid)
  }
  const emitRoot = (event: string, params: unknown) => {
    for (const h of rootHandlers.get(event) ?? []) h(params)
  }
  const record =
    (method: string, page?: number, result: unknown = {}) =>
    async (params?: unknown) => {
      calls.push({ method, params, ...(page !== undefined && { page }) })
      return result
    }

  let onClick: (ref: string) => Promise<void> = async () => {}
  let navResult: unknown
  let evaluateValue: unknown = 'page text'
  const pageSession = {
    Page: {
      setInterceptFileChooserDialog: record(
        'Page.setInterceptFileChooserDialog',
      ),
    },
    DOM: {
      setFileInputFiles: record('DOM.setFileInputFiles'),
      resolveNode: async () => ({ object: { objectId: 'obj-1' } }),
      describeNode: async () => ({
        node: { attributes: options.inputAttributes ?? ['type', 'file'] },
      }),
    },
    Runtime: {
      evaluate: async (params: { expression: string }) => {
        calls.push({ method: 'Runtime.evaluate' })
        if (params.expression.includes("querySelectorAll('iframe')")) {
          return { result: { value: evaluateValue } }
        }
        return { result: { value: 'page text' } }
      },
      callFunctionOn: async (params: { functionDeclaration?: string }) => {
        calls.push({ method: 'Runtime.callFunctionOn', params })
        if (params.functionDeclaration?.includes('this.files?')) {
          return { result: { value: 1 } }
        }
        return {}
      },
    },
    Fetch: {
      enable: record('Fetch.enable'),
      disable: record('Fetch.disable'),
      continueRequest: record('Fetch.continueRequest'),
      continueWithAuth: record('Fetch.continueWithAuth'),
    },
  }
  const frameSession = options.frame
    ? {
        Page: {
          setInterceptFileChooserDialog: async (params?: unknown) => {
            if (options.frameInterceptError) {
              throw options.frameInterceptError
            }
            calls.push({
              method: 'Page.setInterceptFileChooserDialog',
              params,
              frame: true,
            })
          },
        },
        DOM: {
          resolveNode: async () => ({ object: { objectId: 'fobj-1' } }),
          describeNode: async () => ({
            node: { attributes: options.inputAttributes ?? ['type', 'file'] },
          }),
          setFileInputFiles: async (params?: unknown) => {
            calls.push({
              method: 'DOM.setFileInputFiles',
              params,
              frame: true,
            })
          },
        },
        Runtime: {
          callFunctionOn: async (params?: unknown) => {
            calls.push({
              method: 'Runtime.callFunctionOn',
              params,
              frame: true,
            })
          },
        },
      }
    : pageSession
  const ownFrameIds = () => (options.frame ? [options.frame.id] : [])
  const ownFrameSession = (frameId: string) =>
    options.frame && frameId === options.frame.id ? frameSession : undefined
  const pages = [
    { pageId: 1, targetId: 'T1', url: 'https://shop.test/', title: 'Shop' },
  ]
  const liveUrls = new Map<number, string>()
  const downloadHandlers: Record<string, (params: unknown) => void> = {}
  const session = {
    pageUi: tracker,
    protocol: {
      Browser: {
        setDownloadBehavior: record('Browser.setDownloadBehavior'),
        cancelDownload: record('Browser.cancelDownload'),
        setPermission: record('Browser.setPermission'),
        resetPermissions: record('Browser.resetPermissions'),
        on: (event: string, h: (params: unknown) => void) => {
          downloadHandlers[event] = h
          return () => {}
        },
      },
    },
    connectionEpoch: () => 0,
    pages: {
      getSession: async () => ({ session: pageSession, sessionId: 'S1' }),
      getInfo: (id: number) => pages.find((p) => p.pageId === id),
      refresh: async (id: number) => {
        const page = pages.find((p) => p.pageId === id)
        if (!page) return undefined
        const url = liveUrls.get(id)
        if (url !== undefined) page.url = url
        return { ...page }
      },
      list: async () => pages,
      close: record('pages.close'),
    },
    input: (page: number) => ({
      click: (ref: string) => onClick(ref),
      uploadFile: async (_ref: string, files: string[]) => {
        await pageSession.DOM.setFileInputFiles({ files, backendNodeId: 7 })
      },
      handleDialog: async (accept: boolean, promptText?: string) => {
        calls.push({
          method: 'handleDialog',
          params: { accept, promptText },
          page,
        })
        tracker.clearDialog(page)
      },
    }),
    observe: () => ({
      resolveRef: async () => ({ session: pageSession, backendNodeId: 7 }),
      snapshot: async () => ({ text: 'button "Buy" [ref=e1]' }),
      diff: async () => ({ changed: false, text: '', added: 0, removed: 0 }),
      ownFrameIds,
      ownFrameSession,
      frameSession: async (frameId: string) =>
        ownFrameSession(frameId) ?? pageSession,
      frameSessionById: (sessionId: string) =>
        options.frame && sessionId === options.frame.sessionId
          ? frameSession
          : undefined,
    }),
    nav: () => ({
      reload: async () => {
        await onClick('reload')
        return navResult
      },
      goto: async () => {
        await onClick('goto')
        return navResult
      },
    }),
  } as unknown as BrowserSession

  return {
    session,
    tracker,
    calls,
    pages,
    emitSession,
    emitRoot,
    emitDownload: (event: string, params: unknown) =>
      downloadHandlers[event]?.(params),
    setClick: (fn: (ref: string) => Promise<void>) => {
      onClick = fn
    },
    setProbe: (value: unknown) => {
      evaluateValue = value
    },
    setNavigation: (value: unknown) => {
      navResult = value
    },
    setLiveUrl: (pageId: number, url: string) => {
      liveUrls.set(pageId, url)
    },
    openDialog: (type: string, message: string, defaultPrompt?: string) =>
      emitSession('Page.javascriptDialogOpening', {
        url: 'https://shop.test/',
        frameId: 'F1',
        message,
        type,
        hasBrowserHandler: false,
        ...(defaultPrompt !== undefined && { defaultPrompt }),
      }),
  }
}

function text(result: ToolResult): string {
  return result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')
}

const run = (
  tool: Parameters<typeof executeTool>[0],
  args: unknown,
  session: BrowserSession,
  signal?: AbortSignal,
) => executeTool(tool, args, { session, signal })

describe('dialog', () => {
  it('act returns with the dialog noted instead of hanging on a blocked page', async () => {
    const b = fakeBrowser()
    // The click never resolves: a real input ack never arrives while a
    // dialog is up.
    b.setClick(() => {
      b.openDialog('confirm', 'Delete "Q3 report"?')
      return new Promise<void>(() => {})
    })
    const result = await run(
      act,
      { page: 1, kind: 'click', ref: 'e1' },
      b.session,
    )
    expect(result.isError).toBeFalsy()
    expect(text(result)).toContain(
      'A confirm dialog is open on page 1: "Delete \\"Q3 report\\"?"',
    )
    expect(text(result)).toContain('use `dialog`')
    // No diff readback against a frozen page.
    expect(text(result)).not.toContain('Additional context')
  })

  it('act refuses to run while a dialog already blocks the page', async () => {
    const b = fakeBrowser()
    let clicked = false
    b.setClick(async () => {
      clicked = true
    })
    b.openDialog('alert', 'Session expired')
    const result = await run(
      act,
      { page: 1, kind: 'click', ref: 'e1', diff: 'none' },
      b.session,
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('was not run')
    expect(text(result)).toContain('An alert dialog is open')
    expect(clicked).toBe(false)
  })

  it('snapshot and read report a pending dialog instead of reading', async () => {
    const b = fakeBrowser()
    b.openDialog('prompt', 'Your name?', 'guest')
    const snap = await run(snapshot, { page: 1 }, b.session)
    expect(text(snap)).toContain('A prompt dialog is open on page 1')
    expect(text(snap)).toContain('default answer "guest"')
    expect(text(snap)).not.toContain('ref=e1')
    const readResult = await run(read, { page: 1 }, b.session)
    expect(readResult.isError).toBe(true)
    expect(text(readResult)).toContain('A prompt dialog is open')
  })

  it('lists, then accepts a prompt with text', async () => {
    const b = fakeBrowser()
    b.openDialog('prompt', 'Coupon code?')
    const listed = await run(dialog, { action: 'list' }, b.session)
    expect(listed.structuredContent).toEqual({
      dialogs: [
        {
          page: 1,
          type: 'prompt',
          message: 'Coupon code?',
          url: 'https://shop.test/',
        },
      ],
    })
    const accepted = await run(
      dialog,
      { action: 'accept', page: 1, promptText: 'SAVE10' },
      b.session,
    )
    expect(text(accepted)).toContain('Accepted the prompt dialog on page 1')
    expect(b.calls).toContainEqual({
      method: 'handleDialog',
      params: { accept: true, promptText: 'SAVE10' },
      page: 1,
    })
    expect(b.tracker.pendingDialog(1)).toBeUndefined()
  })

  it('accepts a prompt with its suggested answer when none is given', async () => {
    const b = fakeBrowser()
    b.openDialog('prompt', 'File name?', 'Untitled 1')
    const accepted = await run(dialog, { action: 'accept', page: 1 }, b.session)
    expect(text(accepted)).toContain('Accepted the prompt dialog on page 1')
    expect(b.calls).toContainEqual({
      method: 'handleDialog',
      params: { accept: true, promptText: 'Untitled 1' },
      page: 1,
    })
  })

  it('rejects answering when no dialog is open, and promptText on non-prompts', async () => {
    const b = fakeBrowser()
    const none = await run(dialog, { action: 'dismiss', page: 1 }, b.session)
    expect(none.isError).toBe(true)
    b.openDialog('confirm', 'Sure?')
    const wrong = await run(
      dialog,
      { action: 'accept', page: 1, promptText: 'x' },
      b.session,
    )
    expect(wrong.isError).toBe(true)
    expect(b.calls.some((c) => c.method === 'handleDialog')).toBe(false)
  })
})

describe('file_chooser', () => {
  it('open clicks, catches the intercepted chooser and sets the files', async () => {
    const b = fakeBrowser()
    b.setClick(async () => {
      b.emitSession('Page.fileChooserOpened', {
        frameId: 'F1',
        mode: 'selectMultiple',
        backendNodeId: 42,
      })
    })
    const result = await run(
      file_chooser,
      {
        action: 'open',
        page: 1,
        ref: 'e3',
        files: [FILE_A, FILE_B],
      },
      b.session,
    )
    expect(result.isError).toBeFalsy()
    const methods = b.calls.map((c) => [c.method, c.params])
    expect(methods).toEqual([
      ['Page.setInterceptFileChooserDialog', { enabled: true }],
      ['DOM.setFileInputFiles', { files: [FILE_A, FILE_B], backendNodeId: 42 }],
      ['Page.setInterceptFileChooserDialog', { enabled: false }],
    ])
    expect(b.tracker.pendingFileChooser(1)).toBeUndefined()
  })

  it('act intercepts a chooser from a custom button and choose answers it', async () => {
    const b = fakeBrowser()
    b.setClick(async () => {
      b.emitSession('Page.fileChooserOpened', {
        frameId: 'F1',
        mode: 'selectSingle',
        backendNodeId: 7,
      })
    })
    const acted = await run(
      act,
      { page: 1, kind: 'click', ref: 'e5', diff: 'none' },
      b.session,
    )
    expect(text(acted)).toContain('A file chooser is waiting on page 1')
    // Interception is never left on after the action.
    const intercepts = b.calls.filter(
      (c) => c.method === 'Page.setInterceptFileChooserDialog',
    )
    expect(intercepts.map((c) => c.params)).toEqual([
      { enabled: true },
      { enabled: false },
    ])

    const tooMany = await run(
      file_chooser,
      { action: 'choose', page: 1, files: [FILE_A, FILE_B] },
      b.session,
    )
    expect(tooMany.isError).toBe(true)
    const chosen = await run(
      file_chooser,
      { action: 'choose', page: 1, file: FILE_A },
      b.session,
    )
    expect(text(chosen)).toContain('Chose 1 file(s)')
    expect(b.calls).toContainEqual({
      method: 'DOM.setFileInputFiles',
      params: { files: [FILE_A], backendNodeId: 7 },
    })
  })

  it('cannot answer a picker that no file input opened', async () => {
    const b = fakeBrowser()
    b.emitSession('Page.fileChooserOpened', {
      frameId: 'F1',
      mode: 'selectSingle',
    })
    const result = await run(
      file_chooser,
      { action: 'choose', page: 1, file: FILE_A },
      b.session,
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('Ask the user to pick the file')
  })

  it('sends a folder only to an input that takes folders', async () => {
    const folder = import.meta.dir
    const send = async (attributes: string[]) => {
      const b = fakeBrowser({ inputAttributes: attributes })
      const args = { page: 1, file: folder }
      const uploaded = await run(upload, { ...args, ref: 'e1' }, b.session)
      b.emitSession('Page.fileChooserOpened', {
        frameId: 'F1',
        mode: 'selectSingle',
        backendNodeId: 7,
      })
      const chosen = await run(
        file_chooser,
        { ...args, action: 'choose' },
        b.session,
      )
      const sent = b.calls.filter((c) => c.method === 'DOM.setFileInputFiles')
      return { uploaded, chosen, sent: sent.length }
    }

    const plain = await send(['type', 'file', 'id', 'webkitdirectory'])
    expect(plain.sent).toBe(0)
    for (const result of [plain.uploaded, plain.chosen]) {
      expect(result.isError).toBe(true)
      expect(text(result)).toContain(`${folder} is a folder`)
    }

    const directory = await send(['type', 'file', 'webkitdirectory', ''])
    expect(directory.uploaded.isError).toBeFalsy()
    expect(directory.chosen.isError).toBeFalsy()
    expect(directory.sent).toBe(2)
  })

  it('forgets a waiting chooser when the page navigates', async () => {
    const b = fakeBrowser()
    b.setClick(async () => {
      b.emitSession('Page.fileChooserOpened', {
        frameId: 'F1',
        mode: 'selectSingle',
        backendNodeId: 7,
      })
    })
    await run(
      act,
      { page: 1, kind: 'click', ref: 'e5', diff: 'none' },
      b.session,
    )
    expect(b.tracker.pendingFileChooser(1)).toBeDefined()
    b.emitSession('Page.frameStartedNavigating', {
      frameId: 'T1',
      url: 'https://shop.test/other',
      navigationType: 'differentDocument',
    })
    expect(b.tracker.pendingFileChooser(1)).toBeUndefined()
    const choose = await run(
      file_chooser,
      { action: 'choose', page: 1, file: FILE_A },
      b.session,
    )
    expect(choose.isError).toBe(true)
    expect(text(choose)).toContain('no file chooser is waiting')
    b.setClick(async () => {})
    const acted = await run(
      act,
      { page: 1, kind: 'click', ref: 'e5', diff: 'none' },
      b.session,
    )
    expect(text(acted)).not.toContain('A file chooser is waiting')
  })

  it('refuses files or a second folder for a folder input', async () => {
    const directory = import.meta.dir
    const withFolderInput = () =>
      fakeBrowser({
        inputAttributes: [
          'type',
          'file',
          'multiple',
          '',
          'webkitdirectory',
          '',
        ],
      })
    const oneFile = withFolderInput()
    const fileResult = await run(
      upload,
      { page: 1, ref: 'e1', file: FILE_A },
      oneFile.session,
    )
    expect(fileResult.isError).toBe(true)
    expect(text(fileResult)).toContain('takes a folder')
    expect(
      oneFile.calls.filter((call) => call.method === 'DOM.setFileInputFiles'),
    ).toEqual([])

    const twoFolders = withFolderInput()
    const folderResult = await run(
      upload,
      { page: 1, ref: 'e1', files: [directory, `${directory}/..`] },
      twoFolders.session,
    )
    expect(folderResult.isError).toBe(true)
    expect(text(folderResult)).toContain('one folder')
    expect(
      twoFolders.calls.filter(
        (call) => call.method === 'DOM.setFileInputFiles',
      ),
    ).toEqual([])

    const chooser = withFolderInput()
    chooser.emitSession('Page.fileChooserOpened', {
      frameId: 'F1',
      mode: 'selectMultiple',
      backendNodeId: 7,
    })
    const chosen = await run(
      file_chooser,
      { action: 'choose', page: 1, file: FILE_A },
      chooser.session,
    )
    expect(chosen.isError).toBe(true)
    expect(
      chooser.calls.filter((call) => call.method === 'DOM.setFileInputFiles'),
    ).toEqual([])
  })

  it('sends file and files together and keeps file when files is empty', async () => {
    const both = fakeBrowser()
    const sent = await run(
      upload,
      { page: 1, ref: 'e1', file: FILE_A, files: [FILE_B] },
      both.session,
    )
    expect(sent.isError).toBeFalsy()
    expect(text(sent)).toContain('Uploaded 2 file(s)')
    expect(
      both.calls
        .filter((call) => call.method === 'DOM.setFileInputFiles')
        .map((call) => call.params),
    ).toEqual([{ files: [FILE_A, FILE_B], backendNodeId: 7 }])

    const empty = fakeBrowser()
    const kept = await run(
      upload,
      { page: 1, ref: 'e1', file: FILE_A, files: [] },
      empty.session,
    )
    expect(kept.isError).toBeFalsy()
    expect(text(kept)).toContain('Uploaded 1 file(s)')
  })

  it('refuses a file that does not exist instead of choosing it', async () => {
    const b = fakeBrowser()
    b.emitSession('Page.fileChooserOpened', {
      frameId: 'F1',
      mode: 'selectSingle',
      backendNodeId: 7,
    })
    const file = `${import.meta.dir}/no-such-file.pdf`
    const chosen = await run(
      file_chooser,
      { action: 'choose', page: 1, file },
      b.session,
    )
    expect(chosen.isError).toBe(true)
    expect(text(chosen)).toContain('no-such-file.pdf')
    const uploaded = await run(upload, { page: 1, ref: 'e1', file }, b.session)
    expect(uploaded.isError).toBe(true)
    expect(text(uploaded)).toContain('no-such-file.pdf')
    expect(b.calls).toEqual([])
  })

  it('intercepts and answers a chooser in a frame from another site', async () => {
    const b = fakeBrowser({ frame: { id: 'F2', sessionId: 'S2' } })
    b.emitSession(
      'Target.attachedToTarget',
      {
        sessionId: 'S2',
        targetInfo: { type: 'iframe', targetId: 'F2' },
      },
      'S1',
    )
    b.setClick(async () => {
      b.emitSession(
        'Page.fileChooserOpened',
        { frameId: 'F2', mode: 'selectSingle', backendNodeId: 42 },
        'S2',
      )
    })
    const result = await run(
      file_chooser,
      { action: 'open', page: 1, ref: 'e9', file: FILE_A },
      b.session,
    )
    expect(result.isError).toBeFalsy()
    expect(text(result)).toContain('Chose 1 file(s)')
    expect(b.calls).toContainEqual({
      method: 'Page.setInterceptFileChooserDialog',
      params: { enabled: true },
      frame: true,
    })
    expect(b.calls).toContainEqual({
      method: 'Page.setInterceptFileChooserDialog',
      params: { enabled: false },
      frame: true,
    })
    expect(b.calls.filter((c) => c.method === 'DOM.setFileInputFiles')).toEqual(
      [
        {
          method: 'DOM.setFileInputFiles',
          params: { files: [FILE_A], backendNodeId: 42 },
          frame: true,
        },
      ],
    )
    expect(b.tracker.pendingFileChooser(1)).toBeUndefined()
    expect(b.tracker.isChooserArmed(1)).toBe(false)
  })

  it('answers a chooser in a nested subframe through the frame session that opened it', async () => {
    const b = fakeBrowser({ frame: { id: 'F2', sessionId: 'S2' } })
    b.emitSession(
      'Target.attachedToTarget',
      {
        sessionId: 'S2',
        targetInfo: { type: 'iframe', targetId: 'F2' },
      },
      'S1',
    )
    b.setClick(async () => {
      b.emitSession(
        'Page.fileChooserOpened',
        { frameId: 'F_child', mode: 'selectSingle', backendNodeId: 43 },
        'S2',
      )
    })
    const result = await run(
      file_chooser,
      { action: 'open', page: 1, ref: 'e9', file: FILE_A },
      b.session,
    )
    expect(result.isError).toBeFalsy()
    expect(b.calls.filter((c) => c.method === 'DOM.setFileInputFiles')).toEqual(
      [
        {
          method: 'DOM.setFileInputFiles',
          params: { files: [FILE_A], backendNodeId: 43 },
          frame: true,
        },
      ],
    )
    expect(b.tracker.pendingFileChooser(1)).toBeUndefined()
    expect(b.tracker.isChooserArmed(1)).toBe(false)
  })

  it('keeps interception tracked when a frame session is gone and disarms on other failures', async () => {
    const gone = fakeBrowser({
      frame: { id: 'F2', sessionId: 'S2' },
      frameInterceptError: new Error('No session with given id'),
    })
    const armed = await run(
      file_chooser,
      { action: 'arm', page: 1 },
      gone.session,
    )
    expect(armed.isError).toBeFalsy()
    expect(gone.tracker.isChooserArmed(1)).toBe(true)

    const broken = fakeBrowser({
      frame: { id: 'F2', sessionId: 'S2' },
      frameInterceptError: new Error('frame failed'),
    })
    const failed = await run(
      file_chooser,
      { action: 'arm', page: 1 },
      broken.session,
    )
    expect(failed.isError).toBe(true)
    expect(broken.tracker.isChooserArmed(1)).toBe(false)
    expect(
      broken.calls
        .filter(
          (c) => c.method === 'Page.setInterceptFileChooserDialog' && !c.frame,
        )
        .map((c) => c.params),
    ).toEqual([{ enabled: true }, { enabled: false }])
  })

  it('turns interception off when open fails', async () => {
    const unknown = fakeBrowser()
    unknown.setClick(async () => {
      throw new Error('Unknown ref e999')
    })
    const failed = await run(
      file_chooser,
      { action: 'open', page: 1, ref: 'e999', file: FILE_A },
      unknown.session,
    )
    expect(failed.isError).toBe(true)
    expect(text(failed)).toContain('Unknown ref e999')
    expect(unknown.tracker.isChooserArmed(1)).toBe(false)
    expect(
      unknown.calls
        .filter((c) => c.method === 'Page.setInterceptFileChooserDialog')
        .map((c) => c.params),
    ).toEqual([{ enabled: true }, { enabled: false }])

    const single = fakeBrowser()
    single.setClick(async () => {
      single.emitSession('Page.fileChooserOpened', {
        frameId: 'F1',
        mode: 'selectSingle',
        backendNodeId: 42,
      })
    })
    const tooMany = await run(
      file_chooser,
      {
        action: 'open',
        page: 1,
        ref: 'e1',
        files: [FILE_A, FILE_B],
      },
      single.session,
    )
    expect(tooMany.isError).toBe(true)
    expect(text(tooMany)).toContain('accepts one file')
    expect(single.tracker.isChooserArmed(1)).toBe(false)
    expect(single.tracker.pendingFileChooser(1)).toBeUndefined()

    const misplaced = fakeBrowser({ inputAttributes: ['type', 'file'] })
    misplaced.setClick(async () => {
      misplaced.emitSession('Page.fileChooserOpened', {
        frameId: 'F1',
        mode: 'selectSingle',
        backendNodeId: 7,
      })
    })
    const folder = await run(
      file_chooser,
      { action: 'open', page: 1, ref: 'e1', file: import.meta.dir },
      misplaced.session,
    )
    expect(folder.isError).toBe(true)
    expect(text(folder)).toContain('is a folder')
    expect(misplaced.tracker.isChooserArmed(1)).toBe(false)
    expect(misplaced.tracker.pendingFileChooser(1)).toBeUndefined()
  })

  it('cancel fires the input cancel event and disarms', async () => {
    const b = fakeBrowser()
    b.emitSession('Page.fileChooserOpened', {
      frameId: 'F1',
      mode: 'selectSingle',
      backendNodeId: 3,
    })
    const result = await run(
      file_chooser,
      { action: 'cancel', page: 1 },
      b.session,
    )
    expect(text(result)).toContain('Canceled')
    expect(b.calls.map((c) => c.method)).toEqual([
      'Runtime.callFunctionOn',
      'Page.setInterceptFileChooserDialog',
    ])
  })
})

describe('popups', () => {
  it('act says which tab a click opened', async () => {
    const b = fakeBrowser()
    b.setClick(async () => {
      b.emitSession('Page.windowOpen', {
        url: 'https://pay.test/',
        windowName: '',
        windowFeatures: [],
        userGesture: true,
      })
      b.emitRoot('Target.targetCreated', {
        targetInfo: {
          targetId: 'T2',
          type: 'page',
          url: 'https://pay.test/',
          openerId: 'T1',
        },
      })
      b.pages.push({
        pageId: 2,
        targetId: 'T2',
        url: 'https://pay.test/',
        title: 'Pay',
      })
    })
    const acted = await run(
      act,
      { page: 1, kind: 'click', ref: 'e9', diff: 'none' },
      b.session,
    )
    expect(text(acted)).toContain('Opened tab 2: "https://pay.test/"')
    expect(acted.structuredContent).toMatchObject({
      opened: [{ page: 2, url: 'https://pay.test/' }],
    })

    const listed = await run(popups, { action: 'list' }, b.session)
    expect(listed.structuredContent).toEqual({
      popups: [{ page: 2, url: 'https://pay.test/', opener: 1 }],
    })
    const refused = await run(popups, { action: 'close', page: 1 }, b.session)
    expect(refused.isError).toBe(true)
    const closed = await run(popups, { action: 'close', page: 2 }, b.session)
    expect(text(closed)).toContain('Closed popup page 2')
  })

  it('reports the tab a middle click opened and does not call it blocked', async () => {
    const b = fakeBrowser()
    b.setClick(async () => {
      b.tracker.noteMiddleClick(1)
      b.emitRoot('Target.targetCreated', {
        targetInfo: { targetId: 'T2', type: 'page', url: 'about:blank' },
      })
      b.pages.push({
        pageId: 2,
        targetId: 'T2',
        url: 'https://docs.test/mid',
        title: 'Mid',
      })
    })
    const acted = await run(
      act,
      { page: 1, kind: 'click', ref: 'e9', button: 'middle', diff: 'none' },
      b.session,
    )
    expect(text(acted)).toContain('Opened tab 2: "https://docs.test/mid"')
    expect(acted.structuredContent).toMatchObject({
      opened: [{ page: 2, url: 'https://docs.test/mid' }],
    })
    expect(text(acted)).not.toContain('blocked')
  }, 10_000)

  it('does not call a middle click on an element blocked when no tab opens', async () => {
    const b = fakeBrowser()
    b.setClick(async () => {
      b.tracker.noteMiddleClick(1)
    })
    const acted = await run(
      act,
      { page: 1, kind: 'click', ref: 'e9', button: 'middle', diff: 'none' },
      b.session,
    )
    expect(acted.structuredContent).not.toHaveProperty('blockedPopups')
    expect(text(acted)).not.toContain('blocked')
  }, 10_000)

  it('says when the browser blocked a popup instead of calling it a tab', async () => {
    const b = fakeBrowser()
    b.setClick(async () => {
      b.emitSession('Page.windowOpen', {
        url: 'https://blocked.test/',
        windowName: '',
        windowFeatures: [],
        userGesture: true,
      })
    })
    const acted = await run(
      act,
      { page: 1, kind: 'click', ref: 'e9', diff: 'none' },
      b.session,
    )
    const note = text(acted)
    expect(note).toContain('browser blocked a popup')
    expect(note).toContain('https://blocked.test/')
    expect(note).not.toContain('Opened a new tab')
    expect(note).not.toContain('tabs list')
    expect(acted.structuredContent).toMatchObject({
      blockedPopups: ['https://blocked.test/'],
    })
  }, 10_000)

  it('reports a blocked blank popup next to one that opened', async () => {
    const b = fakeBrowser()
    const blank = {
      url: 'about:blank',
      windowName: '',
      windowFeatures: [],
      userGesture: true,
    }
    b.setClick(async () => {
      b.emitSession('Page.windowOpen', blank)
      b.emitRoot('Target.targetCreated', {
        targetInfo: {
          targetId: 'T2',
          type: 'page',
          url: 'about:blank',
          openerId: 'T1',
        },
      })
      b.pages.push({
        pageId: 2,
        targetId: 'T2',
        url: 'about:blank',
        title: '',
      })
      b.emitSession('Page.windowOpen', blank)
    })
    const acted = await run(
      act,
      { page: 1, kind: 'click', ref: 'e9', diff: 'none' },
      b.session,
    )
    expect(acted.structuredContent).toMatchObject({
      opened: [{ page: 2 }],
      blockedPopups: ['about:blank'],
    })
  }, 10_000)

  it('does not call a popup blocked when its target arrived before windowOpen', async () => {
    const b = fakeBrowser()
    b.setClick(async () => {
      b.emitRoot('Target.targetCreated', {
        targetInfo: {
          targetId: 'T2',
          type: 'page',
          url: 'https://pay.test/',
          openerId: 'T1',
        },
      })
      b.pages.push({
        pageId: 2,
        targetId: 'T2',
        url: 'https://pay.test/',
        title: 'Pay',
      })
      b.emitSession('Page.windowOpen', {
        url: 'https://pay.test/',
        windowName: '',
        windowFeatures: [],
        userGesture: true,
      })
    })
    const acted = await run(
      act,
      { page: 1, kind: 'click', ref: 'e9', diff: 'none' },
      b.session,
    )
    expect(text(acted)).toContain('Opened tab 2: "https://pay.test/"')
    expect(text(acted)).not.toContain('browser blocked a popup')
    expect(acted.structuredContent).not.toHaveProperty('blockedPopups')
  }, 10_000)
})

describe('downloads', () => {
  it('lists, waits without a time limit and cancels by guid', async () => {
    const b = fakeBrowser()
    await run(downloads, { action: 'list' }, b.session)
    b.emitDownload('downloadWillBegin', {
      frameId: 'F1',
      guid: 'g1',
      url: 'https://shop.test/invoice.pdf',
      suggestedFilename: 'invoice.pdf',
    })
    const waiting = run(downloads, { action: 'wait' }, b.session)
    b.emitDownload('downloadProgress', {
      guid: 'g1',
      state: 'inProgress',
      receivedBytes: 512,
      totalBytes: 1024,
    })
    b.emitDownload('downloadProgress', {
      guid: 'g1',
      state: 'completed',
      receivedBytes: 1024,
      totalBytes: 1024,
      filePath: '/Users/u/Downloads/invoice.pdf',
    })
    const done = await waiting
    expect(done.structuredContent).toMatchObject({
      download: {
        guid: 'g1',
        state: 'completed',
        path: '/Users/u/Downloads/invoice.pdf',
      },
    })
    expect(b.calls[0]).toEqual({
      method: 'Browser.setDownloadBehavior',
      params: { behavior: 'default', eventsEnabled: true },
    })

    b.emitDownload('downloadWillBegin', {
      frameId: 'F1',
      guid: 'g2',
      url: 'https://shop.test/big.iso',
      suggestedFilename: 'big.iso',
    })
    const canceled = await run(
      downloads,
      { action: 'cancel', guid: 'g2' },
      b.session,
    )
    expect(text(canceled)).toContain('Canceled download g2')
    expect(b.calls).toContainEqual({
      method: 'Browser.cancelDownload',
      params: { guid: 'g2' },
    })
  })

  it('a wait ends when the user stops the agent', async () => {
    const b = fakeBrowser()
    await run(downloads, { action: 'list' }, b.session)
    b.emitDownload('downloadWillBegin', {
      frameId: 'F1',
      guid: 'g3',
      url: 'https://x.test/a',
      suggestedFilename: 'a',
    })
    const controller = new AbortController()
    const waiting = run(
      downloads,
      { action: 'wait' },
      b.session,
      controller.signal,
    )
    controller.abort()
    await expect(waiting).rejects.toThrow()
  })

  it('act notes downloads the action started', async () => {
    const b = fakeBrowser()
    b.setClick(async () => {
      b.emitDownload('downloadWillBegin', {
        frameId: 'F1',
        guid: 'g4',
        url: 'https://shop.test/r.csv',
        suggestedFilename: 'r.csv',
      })
    })
    const acted = await run(
      act,
      { page: 1, kind: 'click', ref: 'e2', diff: 'none' },
      b.session,
    )
    expect(text(acted)).toContain('Download started: "r.csv" (guid g4')
  })
})

describe('challenge notes in snapshot', () => {
  it('names the address the snapshot was read from, not the cached tab address', async () => {
    const session = {
      observe: () => ({
        snapshot: async () => ({
          text: '- button "Next step" [ref=e1]',
          refs: { byRef: new Map() },
          url: 'https://shop.test/danger',
        }),
      }),
      pages: { getInfo: () => ({ url: 'https://shop.test/start' }) },
    } as unknown as BrowserSession
    const snap = await run(snapshot, { page: 1 }, session)
    expect(text(snap)).toContain('origin=https://shop.test/danger')
    expect(text(snap)).not.toContain('origin=https://shop.test/start')
  })

  it('tells the agent to hand a visible Turnstile to the user', async () => {
    const b = fakeBrowser()
    b.setProbe({
      title: 'Login',
      text: 'Sign in',
      frames: [
        {
          src: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile',
          visible: true,
        },
      ],
      markers: [],
    })
    const snap = await run(snapshot, { page: 1 }, b.session)
    expect(text(snap)).toContain(
      'Human verification detected (Cloudflare Turnstile',
    )
    expect(text(snap)).toContain('Do not try to solve')
    expect(text(snap)).toContain('ref=e1')
  })
})

describe('site_permissions', () => {
  it('sets an origin-scoped override and refuses non-web origins', async () => {
    const b = fakeBrowser()
    const ok = await run(
      site_permissions,
      {
        action: 'set',
        origin: 'https://meet.test/room/1',
        permission: 'midi-sysex',
        setting: 'deny',
      },
      b.session,
    )
    expect(ok.isError).toBeFalsy()
    expect(b.calls).toContainEqual({
      method: 'Browser.setPermission',
      params: {
        permission: { name: 'midi', sysex: true },
        setting: 'denied',
        origin: 'https://meet.test',
      },
    })
    const bad = await run(
      site_permissions,
      {
        action: 'set',
        origin: 'file:///etc/passwd',
        permission: 'camera',
        setting: 'grant',
      },
      b.session,
    )
    expect(bad.isError).toBe(true)
    const unknown = await run(
      site_permissions,
      {
        action: 'set',
        origin: 'https://a.test',
        permission: 'usb',
        setting: 'grant',
      },
      b.session,
    )
    expect(unknown.isError).toBe(true)
  })
})

describe('http_auth', () => {
  const challenge = {
    origin: 'https://intranet.test',
    realm: 'Staff',
    scheme: 'basic',
    source: 'Server' as const,
  }
  const creds = {
    origin: 'https://intranet.test',
    username: 'ana',
    password: 'pw',
  }

  it('decides: proxy never, other origin never, once per origin', () => {
    expect(decideAuth({ ...challenge, source: 'Proxy' }, creds, 0)).toEqual({
      response: 'CancelAuth',
      reason: 'proxy',
    })
    expect(
      decideAuth({ ...challenge, origin: 'https://evil.test' }, creds, 0),
    ).toEqual({ response: 'CancelAuth', reason: 'other-origin' })
    expect(decideAuth(challenge, null, 0)).toEqual({
      response: 'CancelAuth',
      reason: 'no-credentials',
    })
    expect(decideAuth(challenge, creds, 0).response).toBe('ProvideCredentials')
    expect(decideAuth(challenge, creds, 1)).toEqual({
      response: 'CancelAuth',
      reason: 'rejected',
    })
  })

  it('reports the challenge, continues paused requests and disarms', async () => {
    const b = fakeBrowser()
    b.pages[0] = {
      ...b.pages[0],
      url: 'https://intranet.test/',
    } as (typeof b.pages)[0]
    b.setClick(async () => {
      b.emitSession('Fetch.requestPaused', { requestId: 'r1' })
      b.emitSession('Fetch.authRequired', {
        requestId: 'r2',
        authChallenge: challenge,
      })
    })
    const result = await run(http_auth, { page: 1 }, b.session)
    expect(text(result)).toContain('basic sign-in for https://intranet.test')
    expect(text(result)).toContain('Ask the user for the username and password')
    expect(b.calls.map((c) => c.method)).toEqual([
      'Fetch.enable',
      'Fetch.continueRequest',
      'Fetch.continueWithAuth',
      'Fetch.disable',
    ])
    expect(b.calls[2]?.params).toEqual({
      requestId: 'r2',
      authChallengeResponse: { response: 'CancelAuth' },
    })
  })

  it('gives credentials to concurrent requests and another realm on the same site', async () => {
    const concurrent = fakeBrowser()
    concurrent.setClick(async () => {
      concurrent.emitSession('Fetch.authRequired', {
        requestId: 'r1',
        authChallenge: challenge,
      })
      concurrent.emitSession('Fetch.authRequired', {
        requestId: 'r2',
        authChallenge: challenge,
      })
    })
    const signedIn = await run(
      http_auth,
      {
        page: 1,
        url: 'https://intranet.test/',
        username: 'ana',
        password: 'pw',
      },
      concurrent.session,
    )
    expect(signedIn.structuredContent).toMatchObject({ signedIn: true })
    expect(text(signedIn)).toContain('Signed in')
    expect(text(signedIn)).not.toContain('rejected')
    expect(
      concurrent.calls
        .filter((c) => c.method === 'Fetch.continueWithAuth')
        .map(
          (c) =>
            (c.params as { authChallengeResponse: { response: string } })
              .authChallengeResponse.response,
        ),
    ).toEqual(['ProvideCredentials', 'ProvideCredentials'])

    const otherRealm = fakeBrowser()
    otherRealm.setClick(async () => {
      otherRealm.emitSession('Fetch.authRequired', {
        requestId: 'doc',
        authChallenge: challenge,
      })
      otherRealm.emitSession('Fetch.authRequired', {
        requestId: 'pic',
        authChallenge: { ...challenge, realm: 'Photos' },
      })
      otherRealm.emitSession('Fetch.authRequired', {
        requestId: 'pic',
        authChallenge: { ...challenge, realm: 'Photos' },
      })
    })
    const pageSignedIn = await run(
      http_auth,
      {
        page: 1,
        url: 'https://intranet.test/',
        username: 'ana',
        password: 'pw',
      },
      otherRealm.session,
    )
    expect(pageSignedIn.structuredContent).toMatchObject({ signedIn: true })
    expect(text(pageSignedIn)).toContain('Signed in')
    expect(text(pageSignedIn)).not.toContain('rejected those credentials')
    expect(
      otherRealm.calls
        .filter((c) => c.method === 'Fetch.continueWithAuth')
        .map(
          (c) =>
            (c.params as { authChallengeResponse: { response: string } })
              .authChallengeResponse.response,
        ),
    ).toEqual(['ProvideCredentials', 'ProvideCredentials', 'CancelAuth'])
  })

  it('uses the page address after a link to another site without url', async () => {
    const b = fakeBrowser()
    b.pages[0] = {
      ...b.pages[0],
      url: 'http://127.0.0.1:53473/',
    } as (typeof b.pages)[0]
    b.setLiveUrl(1, 'http://127.0.0.1:53557/')
    b.setClick(async (ref) => {
      if (ref === 'reload') {
        b.emitSession('Fetch.authRequired', {
          requestId: 'r1',
          authChallenge: {
            origin: 'http://127.0.0.1:53557',
            realm: 'B',
            scheme: 'basic',
            source: 'Server',
          },
        })
      }
    })
    const result = await run(
      http_auth,
      { page: 1, username: 'ana', password: 'pw' },
      b.session,
    )
    expect(result.structuredContent).toMatchObject({
      url: 'http://127.0.0.1:53557/',
      signedIn: true,
    })
    expect(text(result)).toContain('Signed in')
    expect(text(result)).not.toContain('53473')
  })

  it('reports the site it signed in to, not a later cancelled challenge', async () => {
    const b = fakeBrowser()
    b.pages[0] = {
      ...b.pages[0],
      url: 'https://a.test/',
    } as (typeof b.pages)[0]
    b.setClick(async () => {
      b.emitSession('Fetch.authRequired', {
        requestId: 'doc',
        authChallenge: {
          origin: 'https://a.test',
          realm: 'Site A',
          scheme: 'basic',
          source: 'Server',
        },
      })
      b.emitSession('Fetch.authRequired', {
        requestId: 'pic',
        authChallenge: {
          origin: 'https://b.test',
          realm: 'tracker',
          scheme: 'basic',
          source: 'Server',
        },
      })
    })
    const result = await run(
      http_auth,
      {
        page: 1,
        url: 'https://a.test/',
        username: 'ana',
        password: 'pw',
      },
      b.session,
    )
    expect(text(result)).toContain('Signed in')
    expect(text(result)).toContain('Site A')
    expect(text(result)).not.toContain('tracker')
  })

  it('says the page did not load when the site cannot be reached', async () => {
    const b = fakeBrowser()
    b.setNavigation({
      complete: true,
      readyState: 'complete',
      url: 'http://127.0.0.1:9/',
      failed: 'net::ERR_CONNECTION_REFUSED',
    })
    const result = await run(
      http_auth,
      { page: 1, url: 'http://127.0.0.1:9/' },
      b.session,
    )
    expect(text(result)).toContain('could not be loaded')
    expect(text(result)).toContain('net::ERR_CONNECTION_REFUSED')
    expect(text(result)).not.toContain('No HTTP sign-in was requested')
    expect(result.structuredContent).toMatchObject({
      failed: 'net::ERR_CONNECTION_REFUSED',
    })
  })

  it('signs in with credentials and never echoes the password', async () => {
    const b = fakeBrowser()
    b.setClick(async () => {
      b.emitSession('Fetch.authRequired', {
        requestId: 'r1',
        authChallenge: challenge,
      })
    })
    const result = await run(
      http_auth,
      {
        page: 1,
        url: 'https://intranet.test/wiki',
        username: 'ana',
        password: 's3cret-pw',
      },
      b.session,
    )
    expect(text(result)).toContain('Signed in')
    expect(JSON.stringify(result)).not.toContain('s3cret-pw')
    expect(b.calls[1]?.params).toEqual({
      requestId: 'r1',
      authChallengeResponse: {
        response: 'ProvideCredentials',
        username: 'ana',
        password: 's3cret-pw',
      },
    })
    expect(b.calls.at(-1)?.method).toBe('Fetch.disable')
  })
})
