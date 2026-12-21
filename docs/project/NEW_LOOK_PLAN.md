# Roo New Look

Use the v13 interactive prototype for final layout and tokens. Keep the controls listed in v9's feature map, use v10 for the two toolbar buttons, and use v11–v13 for the picker and panel details. Exercise both looks against the same live browser and agent state.

## Source map

| Surface | Owner in the code |
| --- | --- |
| Sidebar | Chromium 155 already ships a vertical tab strip. Roo enables it through `VerticalTabStripStateController` and its profile preference. Extend upstream Views for pinned and unpinned containers, groups, rows and the sidebar header. Keep the tab collection, menus, drag and drop, saved groups and session restore. |
| Top strip and page frame | Chromium Views `ToolbarView`, `BrowserViewTabbedLayoutImpl`, the platform frame and location bar. Keep the omnibox input and popup, extension popups, navigation, accessibility, and caption hit testing. |
| Two chat buttons | Roo's native pinned toolbar action container, existing Chat side-panel entry, and Roo Assistant extension entry. |
| Roo chat | WXT extension's side panel, `ChatFooter`, `ChatInput`, `ChatHeader`, and the existing session/model/tool hooks. Use the same attachment validation, active session state, memory, ACP, agent tools and run controls. |
| AI chat | Chromium Views `ThirdPartyLlmPanelCoordinator` already implements the icon/name/chevron pill and checked native menu. Retain its provider WebContents, persisted config, favicon resolution and page actions. There is no separate provider WebUI to rebuild. |
| New tab | The extension's `AgentCommandHome`, `ConversationInput` and `NewTabChat` route. Preserve recents, schedules, import, provider setup and handoff. |
| Appearance | Extension customization route, backed by profile-scoped Chromium prefs for native choices and extension-local profile storage for extension-only settings. |
| Profiles and color | Chromium's profile picker/window switching, profile attributes and theme service. Never migrate an active WebContents or an agent session across browser profiles. |

## Preference contract

| Control | Storage |
| --- | --- |
| Look | `roo.appearance.look`, string `new` or `classic`. Use New by default when the native stages are ready. The extension can preview New in isolation on older browsers using profile-local storage. |
| Vertical tabs | Existing `roo.vertical_tabs_enabled`, independent of Look. |
| Pinned tiles | `roo.appearance.pinned_tiles`, boolean. Off uses the standard pinned tab presentation. |
| Tab group cards | `roo.appearance.group_cards`, boolean. Off uses standard Chromium group presentation and preserves group membership and commands. |
| Address actions on hover | `roo.appearance.address_hover`, boolean. Off uses standard omnibox affordances. |
| Chat buttons / toolbar labels | Existing `roo.show_assistant`, `roo.show_llm_chat`, and `roo.show_toolbar_labels` prefs. Keep user choices. |
| Type-@ tab mentions | Extension `local:rooTabMentions`, boolean. Off disables the typed trigger. The explicit context picker stays available. |
| Compact composer and New Tab | Profile-local extension switches `local:rooCompactComposer` and `local:rooNewTabLayout`. Compact controls use the same action handlers in both looks. |
| Profile colors | `roo.appearance.profile_colors`, boolean, plus color and intensity per native profile. Reuse the existing theme mode control where available. |
| Profile switching | `roo.appearance.profile_swipe` and `roo.appearance.profile_shortcuts`, booleans. The profile menu stays available. |

Classic keeps the existing omnibox, tab strip, and extension palette. Use shared context and provider components, native tab groups, and the same profile commands in Classic. Avoid writing preference values when switching Look. Registered pref defaults and working control paths must land together before switches are exposed.

## Release order

1. Add Appearance plumbing, New/Classic, and theme tokens. Keep existing Classic backdrop choices.
2. Extend the Chromium vertical strip with sidebar header, pinned tiles and group cards. Verify group and pinned-tab drag/drop plus keyboard navigation.
3. Integrate the top strip, omnibox resting and hover states, page frame and chat buttons. Verify extension popups, window controls and native input behavior.
4. Update the Roo and AI chat panels. Verify provider selection/history, permissions, attachments, pointing, workspace, voice, memory, and active-run controls in both looks.
5. Update the New Tab homepage and verify the agent and model handoff as well as recent sites, scheduled tasks and provider setup.
6. Wire real profile switching and per-profile tint. Verify input thresholds, profile isolation, Auto/Light/Dark, reduced-motion behavior and managed/incognito restrictions.

## Build gate

Finish lightweight checks without touching the release checkout. After 0.0.195, use a dedicated Chromium 155.0.8059.26 source checkout at `packages/browser/BASE_COMMIT`. From `packages/browser` run:

```sh
uv sync
uv run browseros build -m chromium_replace,string_replaces,series_patches,patches,resources,configure \
  -t release -a arm64 -S /path/to/dedicated/chromium/src
```

From the dedicated source root, run `autoninja -C out/Default_browseros_arm64 chrome unit_tests browser_tests`. On Windows configure with `-a x64` and run `ninja -C out\Default_browseros_x64 chrome mini_installer unit_tests browser_tests`. Use a fresh temporary user-data directory for runtime verification.

## Branch handoff

The extension switches and palette are live across extension pages. The tab picker uses browser tab group IDs, and group selection attaches the real member tabs. The home ACP Model chip uses the existing sticky model preference and seeds the first chat with the choice displayed at submit. API-provider models remain configured in the provider's settings.

The native changes are Chromium patches. They add the tile layout, group cards, sidebar profile controls, address summary and actions, chat toolbar styling, compact AI provider panel, and profile tint and switching inputs. The AI panel reads Look when its view is created. Reopen the panel when verifying a Look change.

Remaining visual work includes the 275 ms cross-window tint transition, exact toolbar and rail dimensions, and placing the New tab row between group cards and loose tabs. The rail retains Chromium's tab ordering and its existing New tab button. Native Views, native provider interaction, the omnibox presentation, and platform caption hit testing still need a compiled Mac and Windows pass. The extension build can run independently of Chromium.

After compiling, test tab drag/reorder across both columns, saved and collapsed groups, native toolbar access in full screen, restricted and incognito profile switching, and Page Info and omnibox focus. Exercise switching the AI provider without losing its saved navigation, then check its copy, screenshot, refresh, open-in-tab, pin and close actions. Check Roo chat context, model and permissions in each look, including voice, queue and interrupted turns on a disposable profile.
