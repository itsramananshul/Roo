import { useEffect, useRef } from 'react'
import { rowMenuId } from './ConfiguredTargetRow'

/** Where the focus goes when no row is left. */
export const ADD_TARGET_BUTTON_ID = 'add-target'

/**
 * Keeps the keyboard focus in the list around the delete question: back on the
 * row's menu when the row is still there, else on the row after it, else on
 * the one before it.
 */
export function useFocusAfterDelete(rowIds: string[]) {
  // The rows as they were when the question was asked, nearest first.
  const candidatesRef = useRef<string[]>([])
  const isAskingRef = useRef(false)

  const focusNearestRow = () => {
    const [asked] = candidatesRef.current
    const element = [
      ...candidatesRef.current.map(rowMenuId),
      ADD_TARGET_BUTTON_ID,
    ]
      .map((id) => document.getElementById(id))
      .find((found) => found !== null)
    element?.focus()
    // Done once the row is gone; until then it may still take the focus along.
    if (asked && !rowIds.includes(asked)) candidatesRef.current = []
  }

  // The row can go after the question did, and the focus it held with it.
  const shownRows = rowIds.join('\n')
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a row came or went
  useEffect(() => {
    const [asked] = candidatesRef.current
    if (!asked || isAskingRef.current || rowIds.includes(asked)) return
    const holder = document.activeElement
    // Not when the user has moved on to something else.
    if (!holder || holder === document.body) focusNearestRow()
  }, [shownRows])

  return {
    onAsk: (id: string) => {
      const index = rowIds.indexOf(id)
      isAskingRef.current = true
      candidatesRef.current = [
        ...rowIds.slice(index),
        ...rowIds.slice(0, index).reverse(),
      ]
    },
    onClosed: () => {
      isAskingRef.current = false
      focusNearestRow()
    },
  }
}
