/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { type Dispatch, type SetStateAction, useEffect } from 'react'

function withTabUpdate(
  current: chrome.tabs.Tab,
  changeInfo: chrome.tabs.OnUpdatedInfo,
  tab: chrome.tabs.Tab,
): chrome.tabs.Tab {
  return {
    ...current,
    ...tab,
    ...(changeInfo.title !== undefined && { title: changeInfo.title }),
    ...(changeInfo.url !== undefined && { url: changeInfo.url }),
    ...(changeInfo.favIconUrl !== undefined && {
      favIconUrl: changeInfo.favIconUrl,
    }),
  }
}

/** Keeps attached tabs' names and addresses current when their page moves on. */
export function useFollowAttachedTabs(
  setTabs: Dispatch<SetStateAction<chrome.tabs.Tab[]>>,
) {
  useEffect(() => {
    const listener = (
      tabId: number,
      changeInfo: chrome.tabs.OnUpdatedInfo,
      tab: chrome.tabs.Tab,
    ) => {
      if (
        changeInfo.title === undefined &&
        changeInfo.url === undefined &&
        changeInfo.favIconUrl === undefined
      ) {
        return
      }
      setTabs((tabs) =>
        tabs.some((current) => current.id === tabId)
          ? tabs.map((current) =>
              current.id === tabId
                ? withTabUpdate(current, changeInfo, tab)
                : current,
            )
          : tabs,
      )
    }
    chrome.tabs.onUpdated.addListener(listener)
    return () => chrome.tabs.onUpdated.removeListener(listener)
  }, [setTabs])
}
