interface MarkdownNode {
  type: string
  tagName?: string
  value?: string
  children?: MarkdownNode[]
}

/**
 * Raw HTML that keeps its meaning as an element: line breaks in tables and
 * the few tags agents use for folded or annotated text. Anything else that
 * only looks like a tag (Map<K>, <first name>, a<b and c>d) must stay text
 * instead of becoming an element that loses the words inside it.
 */
const KEPT_TAG =
  /^<\/?(?:a|br|details|summary|sub|sup|kbd|del|ins|picture|source|img)\b[^>]*>$/i
const TAG = /<[^>]*>/g

function escapeTag(tag: string): string {
  return `&lt;${tag.slice(1, -1)}&gt;`
}

function literalise(node: MarkdownNode): void {
  if (node.type === 'raw' && typeof node.value === 'string') {
    node.value = node.value.replace(TAG, (tag) =>
      KEPT_TAG.test(tag.trim()) ? tag : escapeTag(tag),
    )
    return
  }
  for (const child of node.children ?? []) literalise(child)
}

/**
 * Runs before rehype-raw: turns raw tags that are not harmless elements into
 * text, so the reader sees them as typed instead of the sanitizer dropping
 * them along with their contents.
 */
export function rehypeLiteralTags() {
  return (tree: MarkdownNode) => literalise(tree)
}
