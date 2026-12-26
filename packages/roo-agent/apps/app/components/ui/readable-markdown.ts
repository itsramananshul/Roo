import * as mdx from '@mdxeditor/editor'

interface MarkdownImport {
  root: unknown
  markdown: string
  visitors: unknown
  syntaxExtensions: unknown
  mdastExtensions: unknown
  jsxComponentDescriptors: unknown
  jsxKindMismatchPolicy: unknown
  directiveDescriptors: unknown
  codeBlockEditorDescriptors: unknown
  defaultCodeBlockLanguage: unknown
}

// Exported by the package but left out of its type definitions.
const { importMarkdownToLexical, mdastExtensions$ } = mdx as unknown as {
  importMarkdownToLexical: (input: MarkdownImport) => void
  mdastExtensions$: typeof mdx.syntaxExtensions$
}

/** Imports into a throwaway document with the editor's own settings. */
function canRead(realm: mdx.Realm, markdown: string): boolean {
  const scratch = mdx.lexical.createEditor({
    nodes: realm.getValue(mdx.usedLexicalNodes$),
  })
  let readable = false
  scratch.update(
    () => {
      try {
        importMarkdownToLexical({
          root: mdx.lexical.$getRoot(),
          markdown,
          visitors: realm.getValue(mdx.importVisitors$),
          syntaxExtensions: realm.getValue(mdx.syntaxExtensions$),
          mdastExtensions: realm.getValue(mdastExtensions$),
          jsxComponentDescriptors: realm.getValue(mdx.jsxComponentDescriptors$),
          jsxKindMismatchPolicy: realm.getValue(mdx.jsxKindMismatchPolicy$),
          directiveDescriptors: realm.getValue(mdx.directiveDescriptors$),
          codeBlockEditorDescriptors: realm.getValue(
            mdx.codeBlockEditorDescriptors$,
          ),
          defaultCodeBlockLanguage: realm.getValue(
            mdx.defaultCodeBlockLanguage$,
          ),
        })
        readable = true
      } catch {
        readable = false
      }
    },
    { discrete: true },
  )
  return readable
}

const escapeAll = (text: string) => text.replace(/[!-/:-@[-`{-~]/g, '\\$&')

/**
 * What the editor has no form for: tags and <addresses>, code fences, pictures
 * and link definitions. Existing escapes and inline code are matched first so
 * that they are left alone.
 */
const UNSUPPORTED =
  /\\[\s\S]|(?<!`)`[^`\n]+`(?!`)|<|`{3,}|~{3,}|!(?=\[)|\[(?=[^\]\n]+\]:)/g

/**
 * The same text in a form the editor can show in full. The editor stops at
 * the first construct it cannot read, drops the rest and reports no further
 * edits, so such constructs are escaped and appear as the characters they are.
 */
export function readableMarkdown(realm: mdx.Realm, markdown: string): string {
  if (canRead(realm, markdown)) return markdown
  const escaped = markdown.replace(UNSUPPORTED, (match) =>
    match.startsWith('\\') || /^`[^`]/.test(match) ? match : escapeAll(match),
  )
  return canRead(realm, escaped) ? escaped : escapeAll(markdown)
}
