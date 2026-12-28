import { nodeAt } from '@roo/browser-core/core/input/occlusion'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { isWebPage } from './framed-addresses'

/**
 * Which website gets a local file, for the page gate.
 *
 *   element that takes the file -> the document it is of -> that frame's site
 *
 * The address bar does not tell: an upload field can be in a frame of another
 * site. Many upload buttons use a field that is in no page at all; it still
 * has a document, and that one gets the file. Everything here comes from the
 * browser and nothing from scripts in the page, because a page could lie about
 * who it is.
 */
export interface FileReceiver {
  /** Its host; undefined if it is no website, or nobody can say which. */
  site?: string
  /** The document that gets the file; tells those without a site apart. */
  document: string
  /**
   * For a frame of another site than the page around it: the host of that
   * page, or null if that is no website or not known.
   */
  inside?: string | null
}

/** The element that takes the file, by any of the names the browser uses. */
export interface FileTaker {
  backendNodeId?: number
  nodeId?: number
  objectId?: string
}

interface Frame {
  id: string
  url: string
  loaderId?: string
}

interface FrameTree {
  frame: Frame
  childFrames?: FrameTree[]
}

/**
 * `session` is the one the file is sent on: the page's own, or the one of a
 * frame with a process of its own. `pageId` is the page around it, if known.
 * Without a `taker` (files dragged to a point) only a page without frames
 * has a certain receiver. 'gone' if the document of the `taker` has been
 * replaced: the browser would take the file and drop it without a word. Throws
 * when the page does not answer.
 */
export async function fileReceiver(
  browser: BrowserSession,
  session: ProtocolApi,
  pageId: number | undefined,
  taker?: FileTaker,
): Promise<FileReceiver | 'gone'> {
  const frames = framesOf(await treeOf(session))
  const [root] = frames
  const top = pageId === undefined ? undefined : await topOf(browser, pageId)
  const around = top?.site ?? null

  let frame: Frame | undefined
  if (taker) {
    frame = await frameOf(session, taker, frames)
    if (!frame) return 'gone'
  } else if (frames.length === 1 && !(await hasFrames(browser, root.id))) {
    frame = root
  }
  if (!frame) return { document: `in ${documentOf(root)}`, inside: around }

  const site = await siteOf(session, frame)
  const receiver = { ...(site && { site }), document: documentOf(frame) }
  const isPage = frame.id === top?.id
  if (isPage || (site !== undefined && site === around)) return receiver
  return { ...receiver, inside: around }
}

/** Whether an element shows another document, which gets what lands on it. */
export async function isFrameElement(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<boolean> {
  const { node } = await session.DOM.describeNode({ backendNodeId })
  return /^(i?frame|object|embed|fencedframe)$/i.test(node.nodeName ?? '')
}

/**
 * The element that takes files dragged to `point`. Undefined when that is not
 * certain: nothing there, or a frame of a process of its own.
 */
export async function takerAt(
  session: ProtocolApi,
  point: { x: number; y: number },
): Promise<FileTaker | undefined> {
  const backendNodeId = await nodeAt(session, point)
  if (backendNodeId === undefined) return undefined
  const isFrame = await isFrameElement(session, backendNodeId).catch(() => true)
  return isFrame ? undefined : { backendNodeId }
}

async function treeOf(session: ProtocolApi): Promise<FrameTree> {
  return (await session.Page.getFrameTree()).frameTree as FrameTree
}

async function topOf(browser: BrowserSession, pageId: number) {
  const { session } = await browser.pages.getSession(pageId, {
    allowUnresponsive: true,
  })
  const { frame } = await treeOf(session)
  return { id: frame.id, site: await siteOf(session, frame) }
}

function framesOf({ frame, childFrames = [] }: FrameTree): Frame[] {
  return [frame, ...childFrames.flatMap(framesOf)]
}

/** Whether `frameId` has frames in processes of their own. */
async function hasFrames(
  browser: BrowserSession,
  frameId: string,
): Promise<boolean> {
  const { targetInfos } = (await browser.cdp('Target.getTargets')) as {
    targetInfos: { type: string; parentFrameId?: string }[]
  }
  return targetInfos.some(
    ({ type, parentFrameId }) =>
      type === 'iframe' &&
      (parentFrameId === undefined || parentFrameId === frameId),
  )
}

/** The frame whose document `taker` is of; undefined if that is gone. */
async function frameOf(
  session: ProtocolApi,
  { backendNodeId, nodeId, objectId }: FileTaker,
  frames: readonly Frame[],
): Promise<Frame | undefined> {
  // Given several names, the browser goes by the first of these.
  const id =
    nodeId === undefined && backendNodeId !== undefined
      ? backendNodeId
      : (await session.DOM.describeNode({ nodeId, objectId })).node
          .backendNodeId
  const owns = await Promise.all(
    frames.map((frame) => isOf(session, id, frame).catch(() => false)),
  )
  return frames.find((_, index) => owns[index])
}

/** Asked in a world of our own, like siteOf(). Fails if the node is gone. */
async function isOf(
  session: ProtocolApi,
  backendNodeId: number,
  { id }: Frame,
): Promise<boolean> {
  const { object } = await session.DOM.resolveNode({
    backendNodeId,
    executionContextId: await worldIn(session, id),
  })
  const { result } = await session.Runtime.callFunctionOn({
    objectId: object.objectId,
    functionDeclaration: 'function(){return this.ownerDocument===document}',
    returnByValue: true,
  })
  return result.value === true
}

/** A script world in a frame that the page's own scripts cannot reach. */
async function worldIn(session: ProtocolApi, frameId: string): Promise<number> {
  const { executionContextId } = await session.Page.createIsolatedWorld({
    frameId,
    worldName: 'roo-file-receiver',
  })
  return executionContextId
}

/** A frame's document: its next one may come from somewhere else. */
function documentOf({ id, loaderId }: Frame): string {
  return `${id} ${loaderId ?? ''}`
}

/**
 * The host of the website a document belongs to. One without an address of
 * its own (an empty frame, srcdoc) belongs to the page that made it, unless
 * it is sandboxed. Its real origin tells.
 */
async function siteOf(
  session: ProtocolApi,
  { id, url }: Frame,
): Promise<string | undefined> {
  if (isWebPage(url)) {
    return new URL(url.replace(/^(?:blob:|view-source:)+/i, '')).host
  }
  const { result } = await session.Runtime.evaluate({
    contextId: await worldIn(session, id),
    expression: 'self.origin',
    returnByValue: true,
  })
  const origin = String(result.value)
  return isWebPage(origin) ? new URL(origin).host : undefined
}
