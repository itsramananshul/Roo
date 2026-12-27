interface MarkdownNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: MarkdownNode[]
}

function textOf(node: MarkdownNode): string {
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(textOf).join('')
}

/**
 * Table copy and download read the cells back from the page as text, so a
 * link in a cell would leave only its label. Keep the address beside the
 * label in the cell, hidden from view, so it is not lost.
 */
export function rehypeTableLinkUrls() {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode, inCell: boolean) => {
      const cell =
        inCell ||
        (node.type === 'element' &&
          (node.tagName === 'td' || node.tagName === 'th'))
      if (
        node.type === 'element' &&
        node.tagName === 'a' &&
        cell &&
        typeof node.properties?.href === 'string'
      ) {
        const href = node.properties.href
        if (!textOf(node).includes(href)) {
          node.children = [
            ...(node.children ?? []),
            {
              type: 'element',
              tagName: 'span',
              properties: { hidden: true },
              children: [{ type: 'text', value: ` (${href})` }],
            },
          ]
        }
      }
      for (const child of node.children ?? []) visit(child, cell)
    }
    visit(tree, false)
  }
}
