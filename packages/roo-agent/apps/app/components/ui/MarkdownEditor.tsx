import '@mdxeditor/editor/style.css'
import {
  BlockTypeSelect,
  BoldItalicUnderlineToggles,
  CreateLink,
  headingsPlugin,
  InsertThematicBreak,
  ListsToggle,
  linkDialogPlugin,
  linkPlugin,
  listsPlugin,
  MDXEditor,
  type MDXEditorMethods,
  markdownShortcutPlugin,
  quotePlugin,
  type Realm,
  realmPlugin,
  Separator,
  thematicBreakPlugin,
  toolbarPlugin,
  UndoRedo,
} from '@mdxeditor/editor'
import { Check, Copy } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { readableMarkdown } from './readable-markdown'

interface MarkdownEditorProps {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  className?: string
  autoFocus?: boolean
  readOnly?: boolean
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>
  id?: string
}

function EditorToolbar() {
  return (
    <>
      <UndoRedo />
      <Separator />
      <BoldItalicUnderlineToggles />
      <Separator />
      <BlockTypeSelect />
      <Separator />
      <ListsToggle />
      <Separator />
      <CreateLink />
      <InsertThematicBreak />
    </>
  )
}

/** Hands out the editor's settings, which decide what text it can read. */
const realmRefPlugin = realmPlugin<{ ref: React.RefObject<Realm | null> }>({
  init(realm, params) {
    if (params) params.ref.current = realm
  },
})

function usePlugins(
  realmRef: React.RefObject<Realm | null>,
  readOnly?: boolean,
) {
  return useMemo(
    () => [
      realmRefPlugin({ ref: realmRef }),
      headingsPlugin(),
      listsPlugin(),
      quotePlugin(),
      thematicBreakPlugin(),
      linkPlugin(),
      linkDialogPlugin(),
      markdownShortcutPlugin(),
      ...(readOnly ? [] : [toolbarPlugin({ toolbarContents: EditorToolbar })]),
    ],
    [realmRef, readOnly],
  )
}

function CopyMarkdownButton({
  editorRef,
}: {
  editorRef: React.RefObject<MDXEditorMethods | null>
}) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    const markdown = editorRef.current?.getMarkdown() ?? ''
    try {
      await navigator.clipboard.writeText(markdown)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // clipboard access denied
    }
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="mdx-copy-button"
      title="Copy raw markdown"
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      <span>{copied ? 'Copied' : 'Copy markdown'}</span>
    </button>
  )
}

export const MarkdownEditor = ({
  value,
  onChange,
  placeholder,
  className,
  autoFocus,
  readOnly,
  onKeyDown,
  id,
}: MarkdownEditorProps) => {
  const editorRef = useRef<MDXEditorMethods>(null)
  const realmRef = useRef<Realm | null>(null)
  const plugins = usePlugins(realmRef, readOnly)

  const readable = useCallback(
    (markdown: string) =>
      realmRef.current
        ? readableMarkdown(realmRef.current, markdown)
        : markdown,
    [],
  )

  const lastSetMarkdown = useRef(value)

  useEffect(() => {
    if (lastSetMarkdown.current === value) return
    const current = editorRef.current?.getMarkdown() ?? ''
    if (current !== value) {
      lastSetMarkdown.current = value
      editorRef.current?.setMarkdown(readable(value))
    }
  }, [value, readable])

  const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const text = e.clipboardData.getData('text/plain')
    if (!text) return

    const markdownPattern =
      /^#{1,6}\s|^\s*[-*+]\s|^\s*\d+\.\s|\*\*.+\*\*|__.+__|\[.+\]\(.+\)|^>/m
    if (!markdownPattern.test(text)) return

    e.preventDefault()
    e.stopPropagation()
    editorRef.current?.insertMarkdown(readable(text))
  }

  return (
    <div id={id} className={cn('mdx-editor-outer', className)}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: onKeyDown/onPasteCapture forwarding */}
      <div
        className="mdx-editor-themed"
        onKeyDown={onKeyDown}
        onPasteCapture={handlePaste}
      >
        <MDXEditor
          ref={editorRef}
          markdown={value}
          onChange={onChange}
          placeholder={placeholder}
          plugins={plugins}
          autoFocus={autoFocus}
          readOnly={readOnly}
          contentEditableClassName="mdx-content-editable prose prose-sm max-w-none dark:prose-invert"
        />
      </div>
      <div className="mdx-copy-bar">
        <CopyMarkdownButton editorRef={editorRef} />
      </div>
    </div>
  )
}
