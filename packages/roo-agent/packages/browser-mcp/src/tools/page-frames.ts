import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'

/** A document embedded in a page (iframe, frame, object), at any depth. */
export interface PageFrame {
  /** Session its node ids belong to: the page's, or its own for a frame of another site. */
  session: ProtocolApi
  axParams: { frameId?: string }
  documentNodeId: number
  /** False when the frame, or one around it, is not visible on the page. */
  shown: boolean
}

export interface PageFrames {
  frames: PageFrame[]
  /** Visible frames whose content could not be reached. */
  unread: number
}

interface DomNode {
  backendNodeId?: number
  localName?: string
  frameId?: string
  children?: DomNode[]
  shadowRoots?: DomNode[]
  contentDocument?: DomNode
}

type IsVisible = (
  session: ProtocolApi,
  backendNodeId: number,
) => Promise<boolean>

/** A hung frame of another site must not hang the whole read. */
const FRAME_TIMEOUT_MS = 3_000

/** Lists every document embedded in the page, outer frames first. */
export async function listPageFrames(
  browser: BrowserSession,
  page: number,
  isVisible: IsVisible,
): Promise<PageFrames> {
  const { session } = await browser.pages.getSession(page)
  const found: PageFrames = { frames: [], unread: 0 }

  async function visit(
    session: ProtocolApi,
    document: DomNode,
    shown: boolean,
  ): Promise<void> {
    for (const owner of frameOwners(document)) {
      const { backendNodeId, contentDocument, frameId } = owner
      if (backendNodeId === undefined || frameId === undefined) continue
      const frameShown =
        shown && (await isVisible(session, backendNodeId).catch(() => false))
      if (contentDocument?.backendNodeId !== undefined) {
        found.frames.push({
          session,
          axParams: { frameId: contentDocument.frameId ?? frameId },
          documentNodeId: contentDocument.backendNodeId,
          shown: frameShown,
        })
        await visit(session, contentDocument, frameShown)
        continue
      }
      // No document here: the frame runs in a process of its own.
      const own = browser.observe(page).ownFrameSession(frameId)
      const root = own && (await readOwnDocument(own).catch(() => undefined))
      if (!own || root?.backendNodeId === undefined) {
        if (frameShown) found.unread++
        continue
      }
      found.frames.push({
        session: own,
        axParams: {},
        documentNodeId: root.backendNodeId,
        shown: frameShown,
      })
      await visit(own, root, frameShown)
    }
  }

  await visit(session, await readDocument(session), true)
  return found
}

/** Frame elements of one document in page order, shadow roots included. */
function frameOwners(document: DomNode): DomNode[] {
  const owners: DomNode[] = []
  const stack = [document]
  while (stack.length > 0) {
    const node = stack.pop() as DomNode
    if (
      node.localName === 'iframe' ||
      node.localName === 'frame' ||
      node.contentDocument
    ) {
      owners.push(node)
    }
    const inner = [...(node.shadowRoots ?? []), ...(node.children ?? [])]
    for (const child of inner.reverse()) stack.push(child)
  }
  return owners
}

async function readDocument(session: ProtocolApi): Promise<DomNode> {
  const result = await session.DOM.getDocument({ depth: -1, pierce: true })
  return result.root as DomNode
}

async function readOwnDocument(session: ProtocolApi): Promise<DomNode> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      readDocument(session),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('The frame did not answer.')),
          FRAME_TIMEOUT_MS,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
