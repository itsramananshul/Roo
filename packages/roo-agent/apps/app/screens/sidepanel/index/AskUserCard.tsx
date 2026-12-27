import {
  Check,
  Hand,
  MessageCircleQuestion,
  ShieldAlert,
  X,
} from 'lucide-react'
import { type FC, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { logError } from '@/lib/log-error'
import type { AskUserRequest } from '@/modules/ask-user/ask-user.api'
import {
  type AskUserAction,
  askUserTitle,
  buildAnswer,
  questionsForConversation,
  runMayAsk,
  wrappablePieces,
} from '@/modules/ask-user/ask-user.helpers'
import {
  useAnswerQuestion,
  usePendingQuestions,
} from '@/modules/ask-user/ask-user.hooks'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import { useRunningConversations } from '@/modules/chat/conversation-runs.hooks'

/**
 * Cards for questions the agent asked with `ask_user`, above the composer.
 * The run is paused until the user answers here, on the phone page, or
 * presses Stop (which withdraws the question on the server). There is no
 * timeout. Questions from MCP clients without a conversation show in every
 * panel, since no conversation owns them.
 */
export const AskUserCards: FC = () => {
  const { conversationId, status } = useChatSessionContext()
  // The server knows whether the run is going even when this panel is not
  // streaming it (reopened mid-run, a follow-up turn, a dropped stream):
  // a question asked then must still show up here.
  const { data: runningIds } = useRunningConversations()
  const runActive = runMayAsk(status, conversationId, runningIds)
  const { data } = usePendingQuestions(runActive)
  const questions = questionsForConversation(data ?? [], conversationId)
  if (questions.length === 0) return null
  return (
    <div className="mx-3 mb-1 flex max-h-[60vh] flex-col gap-1.5 overflow-y-auto">
      {questions.map((request) => (
        <AskUserCard key={request.id} request={request} />
      ))}
    </div>
  )
}

async function showTab(tabId: number): Promise<void> {
  try {
    const tab = await chrome.tabs.update(tabId, { active: true })
    if (tab?.windowId !== undefined) {
      await chrome.windows.update(tab.windowId, { focused: true })
    }
  } catch (error) {
    logError(error, {
      message: 'Could not bring the takeover tab to the front',
    })
  }
}

const KIND_ICON = {
  question: MessageCircleQuestion,
  approval: ShieldAlert,
  takeover: Hand,
} as const

/**
 * The whole question, however long. It scrolls by itself, so the buttons and
 * the message box stay in reach, and says so: a Mac hides the scroll bar. On
 * a low panel it gives way to the rest of the card (11.5rem of the 60vh above).
 */
const QuestionText: FC<{ text: string; incomplete?: boolean }> = ({
  text,
  incomplete,
}) => {
  const box = useRef<HTMLParagraphElement>(null)
  const [scrolls, setScrolls] = useState(false)
  const pieces = useMemo(() => wrappablePieces(text), [text])
  useEffect(() => {
    const element = box.current
    if (!element) return
    const observer = new ResizeObserver(() =>
      setScrolls(element.scrollHeight > element.clientHeight + 1),
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return (
    <>
      <p
        ref={box}
        className="max-h-[max(3.5rem,min(28vh,60vh_-_11.5rem))] overflow-y-auto whitespace-pre-wrap text-foreground text-sm [overflow-wrap:anywhere]"
      >
        {pieces.map((piece, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces never move
          <Fragment key={index}>
            {index > 0 && <wbr />}
            {piece}
          </Fragment>
        ))}
      </p>
      {(scrolls || incomplete) && (
        <p className="mt-1 text-muted-foreground">
          {incomplete
            ? 'Too long to show in full, so it cannot be approved.'
            : 'Scroll to read all of it.'}
        </p>
      )}
    </>
  )
}

export const AskUserCard: FC<{ request: AskUserRequest }> = ({ request }) => {
  const [typed, setTyped] = useState('')
  const [error, setError] = useState<string | null>(null)
  const answer = useAnswerQuestion()
  const Icon = KIND_ICON[request.kind]
  const tabId = request.page?.tabId

  const act = (action: AskUserAction) => {
    const built = buildAnswer(request, action, typed)
    if ('error' in built) {
      setError(built.error)
      return
    }
    setError(null)
    answer.mutate(
      { id: request.id, body: built.body },
      { onError: (failure) => setError(failure.message) },
    )
  }

  return (
    <div
      role="alert"
      className="shrink-0 rounded-lg border border-[var(--accent-orange)]/40 bg-[var(--accent-orange)]/5 p-2.5 text-xs"
    >
      <div className="mb-1 flex items-center gap-1.5 font-medium text-[11px] text-[var(--accent-orange)] uppercase tracking-wide">
        <Icon className="h-3.5 w-3.5" />
        {askUserTitle(request.kind)}
      </div>
      <QuestionText text={request.question} incomplete={request.incomplete} />
      {request.page && (request.page.title || request.page.url) && (
        <p
          className="mt-1 truncate text-muted-foreground"
          title={request.page.url}
        >
          {request.page.title || request.page.url}
        </p>
      )}
      {request.closeTabs && request.closeTabs.length > 0 && (
        <div className="mt-1.5">
          <p className="text-muted-foreground">
            {request.closeTabs.length === 1
              ? 'Tab to close:'
              : `${request.closeTabs.length} tabs to close:`}
          </p>
          <ul className="mt-0.5 max-h-32 overflow-y-auto rounded border border-border/60 px-2 py-1">
            {request.closeTabs.map((tab) => (
              <li
                key={tab.pageId}
                className="truncate text-muted-foreground"
                title={tab.url}
              >
                {tab.title || tab.url || `Page ${tab.pageId}`}
              </li>
            ))}
          </ul>
        </div>
      )}

      {request.kind === 'question' && request.choices.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {request.choices.map((choice) => (
            <Button
              key={choice}
              size="sm"
              variant="outline"
              className="h-auto max-w-full whitespace-normal text-left text-xs [overflow-wrap:anywhere]"
              disabled={answer.isPending}
              onClick={() => act({ type: 'choice', choice })}
            >
              {choice}
            </Button>
          ))}
        </div>
      )}

      <Textarea
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        onKeyDown={(event) => {
          if (
            request.kind === 'question' &&
            event.key === 'Enter' &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault()
            act({ type: 'send' })
          }
        }}
        rows={request.kind === 'question' ? 2 : 1}
        placeholder={
          request.kind === 'question'
            ? 'Type an answer…'
            : 'Optional note for the agent'
        }
        aria-label="Answer"
        className="mt-2 min-h-0 resize-none bg-background text-xs"
      />

      <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
        {request.kind === 'question' && (
          <>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-xs"
              disabled={answer.isPending}
              onClick={() => act({ type: 'skip' })}
            >
              Skip
            </Button>
            <Button
              size="sm"
              className="h-7 text-xs"
              disabled={answer.isPending}
              onClick={() => act({ type: 'send' })}
            >
              Send
            </Button>
          </>
        )}
        {request.kind === 'approval' && (
          <>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              disabled={answer.isPending}
              onClick={() => act({ type: 'deny' })}
            >
              <X className="h-3.5 w-3.5" />
              Deny
            </Button>
            {!request.incomplete && (
              <Button
                size="sm"
                className="h-7 text-xs"
                disabled={answer.isPending}
                onClick={() => act({ type: 'approve' })}
              >
                <Check className="h-3.5 w-3.5" />
                Approve
              </Button>
            )}
          </>
        )}
        {request.kind === 'takeover' && (
          <>
            {tabId !== undefined && (
              <Button
                size="sm"
                variant="ghost"
                className="mr-auto h-7 text-xs"
                onClick={() => void showTab(tabId)}
              >
                Show tab
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              disabled={answer.isPending}
              onClick={() => act({ type: 'cant' })}
            >
              I can't
            </Button>
            <Button
              size="sm"
              className="h-7 text-xs"
              disabled={answer.isPending}
              onClick={() => act({ type: 'done' })}
            >
              <Check className="h-3.5 w-3.5" />
              Done
            </Button>
          </>
        )}
      </div>
      {error && <p className="mt-1 text-destructive">{error}</p>}
    </div>
  )
}
