import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import { Brain, History, Loader2, MessageSquare, Search } from 'lucide-react'
import { type FC, type ReactNode, useEffect, useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import { messagePlainText } from '@/modules/chat/conversation-branch'
import {
  type ConversationSearchHit,
  useConversationSearch,
} from '@/modules/chat/conversation-search.hooks'

dayjs.extend(relativeTime)

const DEBOUNCE_MS = 250

/**
 * Header button and dialog that search every stored conversation and memory
 * note, plus pages from browsing memory when the user turned it on. Picking a
 * conversation hit opens it in this tab and scrolls to the matching message;
 * a page hit opens the page in a new tab.
 */
export const ChatSearchButton: FC = () => {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="roo-glass grid size-8 cursor-pointer place-items-center rounded-full text-foreground/80 shadow-none transition-colors hover:text-foreground"
        title="Search conversations and memory"
      >
        <Search className="h-4 w-4" />
        <span className="sr-only">Search conversations and memory</span>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="flex max-h-[85vh] flex-col gap-3 p-4">
          <DialogHeader>
            <DialogTitle>Search</DialogTitle>
            <DialogDescription>
              Conversations and memory on this device.
            </DialogDescription>
          </DialogHeader>
          {open && <SearchBody onPicked={() => setOpen(false)} />}
        </DialogContent>
      </Dialog>
    </>
  )
}

const SearchBody: FC<{ onPicked: () => void }> = ({ onPicked }) => {
  const { conversationId, messages, openConversation } = useChatSessionContext()
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')

  useEffect(() => {
    const timer = setTimeout(() => setQuery(input), DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [input])

  const { data, isFetching, isError, isPlaceholderData } =
    useConversationSearch(query)
  const hasQuery = query.trim().length > 0

  const pick = (hit: ConversationSearchHit) => {
    let focusId = hit.messageId
    // The open conversation may hold client ids for messages the server
    // stored under its own; find the live copy by the matched text instead.
    if (
      hit.conversationId === conversationId &&
      !messages.some((message) => message.id === focusId)
    ) {
      const partial = hit.snippet.startsWith('…') || hit.snippet.endsWith('…')
      const core = hit.snippet.replace(/^…|…$/g, '').trim()
      const sameRole = messages.filter((message) => message.role === hit.role)
      const exact = partial
        ? undefined
        : sameRole.find(
            (message) => messagePlainText(message) === hit.snippet.trim(),
          )
      const live =
        exact ??
        sameRole.find((message) =>
          messagePlainText(message).includes(core.slice(0, 80)),
        )
      if (live) focusId = live.id
    }
    openConversation(hit.conversationId, { focusMessageId: focusId })
    onPicked()
  }

  return (
    <>
      <div className="relative">
        <Search className="absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
        <Input
          autoFocus
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="Search messages and memory…"
          className="pl-8"
          aria-label="Search query"
        />
        {isFetching && (
          <Loader2 className="absolute top-2.5 right-2.5 size-4 animate-spin text-muted-foreground" />
        )}
      </div>

      <div className="styled-scrollbar -mx-1 min-h-0 flex-1 overflow-y-auto px-1">
        {!hasQuery ? null : isError ? (
          <p className="py-6 text-center text-muted-foreground text-sm">
            Search isn’t available right now.
          </p>
        ) : data &&
          !isPlaceholderData &&
          data.conversations.length === 0 &&
          (data.memory?.length ?? 0) === 0 &&
          (data.pages?.length ?? 0) === 0 ? (
          <p className="py-6 text-center text-muted-foreground text-sm">
            Nothing matches “{query.trim()}”.
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            {data && data.conversations.length > 0 && (
              <Section
                icon={<MessageSquare className="size-3.5" />}
                title="Conversations"
              >
                {data.conversations.map((hit) => (
                  <li key={`${hit.conversationId}:${hit.messageId}`}>
                    <button
                      type="button"
                      onClick={() => pick(hit)}
                      className="flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted/60"
                    >
                      <span className="flex items-center gap-2 text-[11px] text-muted-foreground">
                        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                          {hit.title ?? 'Conversation'}
                        </span>
                        <span className="shrink-0">
                          {dayjs(hit.lastMessagedAt).fromNow()}
                        </span>
                      </span>
                      <span className="line-clamp-3 text-xs">
                        <span className="text-muted-foreground">
                          {hit.role === 'user' ? 'You: ' : 'Agent: '}
                        </span>
                        <Highlighted
                          text={hit.snippet}
                          ranges={hit.highlights}
                        />
                      </span>
                    </button>
                  </li>
                ))}
              </Section>
            )}
            {data?.memory === null && (
              <p className="px-2 text-[11px] text-muted-foreground">
                Memory search is unavailable.
              </p>
            )}
            {data?.memory && data.memory.length > 0 && (
              <Section icon={<Brain className="size-3.5" />} title="Memory">
                {data.memory.map((note) => (
                  <li key={note.id}>
                    <a
                      href="/app.html#/settings/memory"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex flex-col gap-0.5 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-muted/60"
                      title="Open memory settings"
                    >
                      <span className="line-clamp-2">{note.text}</span>
                      <span className="text-[11px] text-muted-foreground">
                        {note.kind}
                        {note.pinned ? ' · pinned' : ''}
                      </span>
                    </a>
                  </li>
                ))}
              </Section>
            )}
            {data?.pages && data.pages.length > 0 && (
              <Section
                icon={<History className="size-3.5" />}
                title="Pages I've seen"
              >
                {data.pages.map((page) => (
                  <li key={page.id}>
                    <a
                      href={page.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={onPicked}
                      className="flex flex-col gap-0.5 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-muted/60"
                      title={page.url}
                    >
                      <span className="flex items-center gap-2 text-[11px] text-muted-foreground">
                        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                          {page.title || page.host}
                        </span>
                        <span className="shrink-0">
                          {dayjs(page.visitedAt).fromNow()}
                        </span>
                      </span>
                      <span className="truncate text-[11px] text-muted-foreground">
                        {page.host}
                      </span>
                      {page.snippet && (
                        <span className="line-clamp-2">
                          <Highlighted
                            text={page.snippet}
                            ranges={page.highlights}
                          />
                        </span>
                      )}
                    </a>
                  </li>
                ))}
              </Section>
            )}
          </div>
        )}
      </div>
    </>
  )
}

const Section: FC<{ icon: ReactNode; title: string; children: ReactNode }> = ({
  icon,
  title,
  children,
}) => (
  <section className="flex flex-col gap-1">
    <h3 className="flex items-center gap-1.5 px-2 font-medium text-[11px] text-muted-foreground uppercase tracking-wide">
      {icon}
      {title}
    </h3>
    <ul className="flex flex-col">{children}</ul>
  </section>
)

/** Renders the snippet with the server's match ranges emphasized. */
const Highlighted: FC<{ text: string; ranges: Array<[number, number]> }> = ({
  text,
  ranges,
}) => {
  const pieces: ReactNode[] = []
  let cursor = 0
  for (const [start, end] of ranges) {
    if (start < cursor || end > text.length || start >= end) continue
    if (start > cursor) pieces.push(text.slice(cursor, start))
    pieces.push(
      <mark
        key={start}
        className="rounded-sm bg-[var(--accent-orange)]/20 px-0.5 text-foreground"
      >
        {text.slice(start, end)}
      </mark>,
    )
    cursor = end
  }
  if (cursor < text.length) pieces.push(text.slice(cursor))
  return <>{pieces}</>
}
