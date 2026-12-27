interface MarkdownNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: MarkdownNode[]
}

const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

function textOf(node: MarkdownNode): string {
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(textOf).join('')
}

function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
}

/**
 * Gives headings the same kind of id links use (`#some-heading`), so a link
 * to a heading in the same reply has a target.
 */
export function rehypeHeadingIds() {
  return (tree: MarkdownNode) => {
    const counts = new Map<string, number>()
    const visit = (node: MarkdownNode) => {
      if (
        node.type === 'element' &&
        node.tagName &&
        HEADINGS.has(node.tagName)
      ) {
        if (typeof node.properties?.id !== 'string') {
          const base = slugify(textOf(node)) || 'section'
          const seen = counts.get(base) ?? 0
          counts.set(base, seen + 1)
          const id = seen === 0 ? base : `${base}-${seen}`
          node.properties = { ...node.properties, id }
        }
      }
      for (const child of node.children ?? []) visit(child)
    }
    visit(tree)
  }
}
