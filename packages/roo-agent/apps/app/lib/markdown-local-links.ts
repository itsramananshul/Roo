import { localPathFromHref } from '@/modules/chat/message-previews'

interface MarkdownNode {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  value?: string
  children?: MarkdownNode[]
}

export const LOCAL_LINK_ID_PREFIX = 'roo-local-file:'

export function localLinkId(path: string): string {
  return `${LOCAL_LINK_ID_PREFIX}${encodeURIComponent(path)}`
}

export function localPathFromLinkId(id: string | undefined): string | null {
  if (!id?.startsWith(LOCAL_LINK_ID_PREFIX)) return null
  try {
    return decodeURIComponent(id.slice(LOCAL_LINK_ID_PREFIX.length))
  } catch {
    return null
  }
}

/** True for the span this plugin makes out of a local file link. */
export function isLocalFileLink(node: {
  properties?: Record<string, unknown>
}): boolean {
  const id = node.properties?.id
  return typeof id === 'string' && id.startsWith(LOCAL_LINK_ID_PREFIX)
}

function textOf(node: MarkdownNode): string {
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(textOf).join('')
}

function rewrite(node: MarkdownNode): void {
  if (!node.children) return
  node.children = node.children.map((child) => {
    if (child.type === 'element' && child.tagName === 'a') {
      const href = child.properties?.href
      const path = typeof href === 'string' ? localPathFromHref(href) : null
      if (path) {
        const children = [...(child.children ?? [])]
        // The path stays visible: on Windows a file link used to be stripped
        // to "[blocked]" with the path nowhere in the text.
        if (!textOf(child).includes(path)) {
          children.push({ type: 'text', value: ` (${path})` })
        }
        return {
          type: 'element',
          tagName: 'span',
          properties: { id: localLinkId(path) },
          children,
        }
      }
    }
    rewrite(child)
    return child
  })
}

/**
 * Runs before raw HTML and the sanitizer: a link to a local file becomes a
 * span the link component recognises, so `file:` and `C:` targets keep their
 * address instead of being removed as unsafe.
 */
export function rehypeLocalFileLinks() {
  return (tree: MarkdownNode) => rewrite(tree)
}
