import { expect, it, mock } from 'bun:test'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('react-router', () => ({
  Link: ({
    children,
    className,
  }: {
    children?: ReactNode
    className?: string
  }) => createElement('a', { className }, children),
}))
const Wrap = ({ children }: { children?: ReactNode }) => children ?? null
mock.module('@/components/ui/alert-dialog', () => ({
  AlertDialog: Wrap,
  AlertDialogAction: Wrap,
  AlertDialogCancel: Wrap,
  AlertDialogContent: Wrap,
  AlertDialogDescription: Wrap,
  AlertDialogFooter: Wrap,
  AlertDialogHeader: Wrap,
  AlertDialogTitle: Wrap,
}))

const { ConversationItem } = await import('./ConversationItem')

it('shows the delete button when it has keyboard focus', () => {
  const html = renderToStaticMarkup(
    createElement(ConversationItem, {
      conversation: {
        id: 'c1',
        lastUserMessage: 'Hi',
        lastMessagedAt: Date.now(),
        isRunning: false,
      } as never,
      onDelete: () => {},
      isActive: false,
    }),
  )
  expect(html).toContain('focus-visible:opacity-100')
})
