import type { BrowserSession } from '@roo/browser-core/core/session'

/**
 * Which addresses a page shows in its frames, for the page gate.
 *
 *   page's frame tree -> frames in the page's own process, at any depth
 *   browser's targets -> frames with a process of their own (a sandboxed
 *                        file, a data: address); each names its parent frame
 *   such a frame's tree -> what it frames in turn
 *
 * Below a frame from the web nothing is looked up further: the browser keeps
 * files and Roo's own pages out of websites, wherever a website is shown.
 */

interface FrameTree {
  frame: { id: string; url: string }
  childFrames?: FrameTree[]
}

interface FrameTarget {
  targetId: string
  type: string
  url: string
  parentFrameId?: string
}

/** An address whose page the browser treats as a website. */
const WEB_PAGE = /^(?:(?:blob|view-source):)*https?:/i

export function isWebPage(url: string): boolean {
  return WEB_PAGE.test(url)
}

export interface FramedAddresses {
  /** The page that shows the frames; a tab can be on its way to another. */
  page: string
  framed: string[]
}

/** Throws when the browser or a frame does not answer. */
export async function framedAddresses(
  browser: BrowserSession,
  pageId: number,
): Promise<FramedAddresses> {
  const found: string[] = []
  /** Frames seen so far, and whether each belongs to a website. */
  const known = new Map<string, boolean>()
  const add = ({ frame, childFrames = [] }: FrameTree, inWeb: boolean) => {
    const web = inWeb || isWebPage(frame.url)
    known.set(frame.id, web)
    for (const child of childFrames) {
      found.push(child.frame.url)
      add(child, web)
    }
  }
  const { session } = await browser.pages.getSession(pageId, {
    allowUnresponsive: true,
  })
  const top = (await session.Page.getFrameTree()).frameTree as FrameTree
  add(top, false)

  const { targetInfos } = (await browser.cdp('Target.getTargets')) as {
    targetInfos: FrameTarget[]
  }
  let rest = targetInfos.filter(({ type }) => type === 'iframe')
  for (;;) {
    // One that does not name its parent could be in any page, so in this one.
    const next = rest.filter(
      ({ parentFrameId }) =>
        parentFrameId === undefined || known.has(parentFrameId),
    )
    if (next.length === 0) return { page: top.frame.url, framed: found }
    rest = rest.filter((target) => !next.includes(target))
    for (const { targetId, url, parentFrameId } of next) {
      found.push(url)
      const inWeb =
        isWebPage(url) || known.get(parentFrameId ?? targetId) === true
      if (inWeb) known.set(targetId, true)
      else add(await treeOfFrame(browser, pageId, targetId), false)
    }
  }
}

/**
 * What the frame behind `sessionId`, with a process of its own, shows in turn.
 * Frames in it that have their own process again have their own session too.
 */
export async function framedInSession(
  browser: BrowserSession,
  sessionId: string,
): Promise<string[]> {
  const { frameTree } = (await browser.cdp(
    'Page.getFrameTree',
    {},
    sessionId,
  )) as { frameTree: FrameTree }
  const below = ({ childFrames = [] }: FrameTree): string[] =>
    childFrames.flatMap((child) => [child.frame.url, ...below(child)])
  return below(frameTree)
}

/** The frame tree below a frame that has a process of its own. */
async function treeOfFrame(
  browser: BrowserSession,
  pageId: number,
  targetId: string,
): Promise<FrameTree> {
  // The page's observer keeps a session for such frames. Attaching a second
  // time and letting go again would make it forget its own.
  const session = await browser.observe(pageId).frameSession(targetId)
  const tree = (await session.Page.getFrameTree()).frameTree as FrameTree
  if (tree.frame.id === targetId) return tree

  // It has none for a frame inside another such frame.
  const { sessionId } = (await browser.cdp('Target.attachToTarget', {
    targetId,
    flatten: true,
  })) as { sessionId: string }
  try {
    const answer = await browser.cdp('Page.getFrameTree', {}, sessionId)
    return (answer as { frameTree: FrameTree }).frameTree
  } finally {
    await browser.cdp('Target.detachFromTarget', { sessionId }).catch(() => {})
  }
}
