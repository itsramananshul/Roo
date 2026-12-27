import { beforeEach, expect, it, setDefaultTimeout } from 'bun:test'
import {
  mountTree,
  resetServer,
  savedConversation,
  server,
} from '@/modules/chat/chat-session.test-harness'

const { createElement } = await import('react')
const { Route, Routes, useLocation, useNavigate } = await import('react-router')
const { ChatHistory } = await import('./ChatHistory')
const { ChatSessionProvider, useChatSessionContext } = await import(
  '@/modules/chat/chat-session-context'
)

setDefaultTimeout(15_000)

const ID = '00000000-0000-4000-8000-00000000000c'
let session: ReturnType<typeof useChatSessionContext>
let navigate: ReturnType<typeof useNavigate>
let path: string

function Probe() {
  session = useChatSessionContext()
  navigate = useNavigate()
  path = useLocation().pathname
  return null
}

beforeEach(async () => {
  await resetServer()
  savedConversation({ id: ID, targetType: 'browseros' }, 'hello', 'hi')
})

it('refreshes while the history page stays open', async () => {
  await resetServer()
  const panel = await mountTree(
    createElement(
      ChatSessionProvider,
      null,
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: '/history',
          element: createElement(ChatHistory),
        }),
        createElement(Route, { path: '*', element: null }),
      ),
    ),
    '/history',
  )
  await panel.settle()
  expect(document.body.textContent).not.toContain('Chat from the phone')

  savedConversation(
    { id: ID, targetType: 'browseros' },
    'Chat from the phone',
    'ok',
  )
  const added = server.saved.get(ID)
  if (added) added.lastUserMessage = 'Chat from the phone'
  await panel.settle(5500)
  expect(document.body.textContent).toContain('Chat from the phone')
  await panel.unmount()
})

it('starts a fresh chat from the empty history action', async () => {
  const panel = await mountTree(
    createElement(
      ChatSessionProvider,
      null,
      createElement(Probe),
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: '/history',
          element: createElement(ChatHistory),
        }),
        createElement(Route, { path: '*', element: null }),
      ),
    ),
    `/?conversationId=${ID}`,
  )
  await panel.settle()
  expect(session.conversationId).toBe(ID)
  expect(session.messages).toHaveLength(2)

  server.saved.clear()
  await panel.run(() => navigate('/history'))
  await panel.settle()
  const action = [...document.querySelectorAll('button, a')].find((element) =>
    element.textContent?.includes('Start a new chat'),
  )
  expect(action).toBeDefined()
  const propsKey = Object.keys(action ?? {}).find((key) =>
    key.startsWith('__reactProps$'),
  )
  const onClick = (
    action as unknown as Record<string, { onClick?: (event: unknown) => void }>
  )[propsKey ?? '']?.onClick
  expect(onClick).toBeFunction()
  await panel.run(() => {
    onClick?.({
      button: 0,
      preventDefault() {},
      metaKey: false,
      altKey: false,
      ctrlKey: false,
      shiftKey: false,
    })
  })

  expect(path).toBe('/')
  expect(session.conversationId).not.toBe(ID)
  expect(session.messages).toEqual([])
  await panel.unmount()
})
