interface MarkdownNode {
  type: string
  value?: string
  children?: MarkdownNode[]
}

function breakText(node: MarkdownNode): void {
  if (!node.children) return
  const children: MarkdownNode[] = []
  for (const child of node.children) {
    if (
      child.type === 'text' &&
      typeof child.value === 'string' &&
      child.value.includes('\n')
    ) {
      child.value.split('\n').forEach((part, index) => {
        if (index > 0) children.push({ type: 'break' })
        if (part) children.push({ type: 'text', value: part })
      })
    } else {
      breakText(child)
      children.push(child)
    }
  }
  node.children = children
}

/**
 * Markdown treats a single line break as a space. In the user's own message
 * every line they typed stays a line on screen.
 */
export function remarkSoftLineBreaks() {
  return (tree: MarkdownNode) => breakText(tree)
}
