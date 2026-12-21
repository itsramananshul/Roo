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
| Settings | Chromium Settings styles its existing toolbar, navigation and section elements from the Look preference. Roo Settings applies matching tokens in its shared sidebar layout. The Look preference is read-only in native Settings and remains writable through Roo Appearance. |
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

The native changes are Chromium patches. Both Settings surfaces listen to the profile’s Look choice and apply the v13 styling in New. Classic uses the original Settings presentation. They add the tile layout, group cards, sidebar profile controls, address summary and actions, chat toolbar styling, compact AI provider panel, and profile tint and switching inputs. The AI panel reads Look when its view is created. Reopen the panel when verifying a Look change.

### Native v13 measurements

Headless Chrome measured `roo-v13.html` in a 1440 × 900 viewport at 1×, with the profile tint switched off. CSS pixels map to Views DIPs. Native window captions still receive their platform inset, and explicitly enabled bookmarks bars retain their own row.

| v13 element | Computed box and spacing | Dark | Light |
| --- | --- | --- | --- |
| Rail | 222 wide, 11 side insets, 6 top and 16 bottom padding | `#191a1c` | `#f6f6f7` |
| Profile row | 200 × 32, panda 24, chevron button 38 × 27 | Transparent | Transparent |
| Pinned tile | 97 × 40, 6 gap, radius 8, 22 DIP built icon (19 in v13) | `#252629` | `#ececef` |
| Group card | 200 wide, radius 10, padding 4, gap 6 | `#222326` | `#ededf0` |
| Group heading | 34 high, 14px at weight 650, 6 side padding | `#f2f3f8` | `#151721` |
| Group tab, loose tab and New tab | 35 high, radius 7, 10 child indent, 24 × 24 close hit area | Selected `#36373b` | Selected `#e1e3ec` |
| Toolbar | 43 high, 7 leading padding, 6 section gap, 28 × 28 navigation buttons | `#1d1e20` | `#ffffff` |
| Address | 32 high, radius 8, 8 leading padding, 27 × 27 action buttons | Transparent, hover `#2d2e32` | Transparent, hover `#e9e9ee` |
| Workspace | 4 side and bottom gutter, radius 9, 1 border | `#202124`, border `#38393e` | `#ffffff`, border `#dcdee5` |
| Roo chat | 408 panel width in capture mode, 14 padding, 379 × 34 header and 379 × 83 composer | Composer `#292a2e` | Composer `#fafafd` |
| New tab | 650 composer width, 80 panda, 14 gap, 16 composer radius | Composer `#292a2e` | Composer `#f4f4f7` |

The inline **New tab** uses Chromium's New Tab action and menu. It sits after the last visible group or at the start of the loose list when there are no visible groups. Chromium's order is retained for deliberately interleaved loose tabs and groups, including link drops, tab dragging and keyboard traversal. Classic and the collapsed rail expose the footer button.

When a profile switch activates its destination window, that window interpolates the rail and toolbar paint from the source colors over 275 ms. The switch uses Chromium's profile window API and honours its reduced-motion setting. Custom theme images remain supported.

The expanded pinned grid prefers transparent SVG favicons, regular favicons with alpha, and manifest icons with the default “any” purpose. Roo removes edge-connected square mattes when possible and uses a monogram when it cannot isolate a mark. The public Calendar and Gmail landing pages can fall back to Roo’s bundled product marks when Workspace supplies only a small generic icon. The native provider menu uses the same transparent brand paths as Roo’s existing icon library. Tab mentions and chat attachments read cached favicons from Chromium and clean them locally.

### Verification before compile

- The HTTP server integration test on `5294a0d1` (`origin/main`) fails at the same startup step as this branch. The default `Roo Navigator` binary is absent. After building, run `ROO_BINARY=/path/to/dedicated/Roo/binary ROO_TEST_HEADLESS=true bun test tests/server.integration.test.ts` from `packages/roo-agent/apps/server`. The test creates a temporary user-data directory.
- The [Fallow baseline](NEW_LOOK_FALLOW_BASELINE.md) lists all findings on `origin/main`. The branch introduced none.

## Compiled-build parity checklist

Run every checkbox four times, on macOS New, macOS Classic, Windows New and Windows Classic. Record the OS and Look with any issue. Use a fresh temporary user-data directory on each OS and two disposable regular profiles in it. Set up the same extensions and test providers in each run. Use fixture pages and test accounts for context, permissions, voice, files and scheduled work.

### Appearance and profiles

- [ ] Open Settings → Appearance from settings navigation and Roo chat. Toggle New and Classic with an open tab, draft, running chat and selected provider. Confirm those selections and pending work survive. Reopen AI chat and confirm the new panel style.
- [ ] Check neutral dark and pure-white light surfaces. Switch Auto, Light and Dark and verify native chrome, settings, home and Roo chat use the expected mode.
- [ ] Exercise all ten profile color presets, the custom color input, and intensity at 0%, 24% and 60%. Disable profile colors and re-enable them. Confirm each profile remembers its own choices after closing and reopening.
- [ ] Switch by the sidebar chevron and standard profile menu, toolbar grip drag and swipe, and Ctrl+Shift+[ / ]. Check both directions and rapid consecutive switches. The receiving rail and toolbar should transition over 275 ms with motion enabled and switch immediately with reduced motion.
- [ ] Disable gesture and keyboard switching individually. Check that the profile menu still works and regular profiles never inherit another profile's tabs, credentials, provider cookies, local files, agent drafts or history. Try a locked profile and an incognito window.
- [ ] Toggle vertical tabs, pinned tiles, group cards, hover address actions, chat tab mentions, compact composer, centered new-tab layout, both chat buttons, toolbar labels and queue presentation independently. Verify Classic styling and backdrop settings still apply.

### Window, tabs and toolbar

- [ ] Check macOS traffic lights and Windows minimize, maximize, restore, close and snap. Move, resize and maximize the window. Enter and exit fullscreen. Verify keyboard and pointer targets, native hit testing, and browser menu access at narrow widths.
- [ ] Toggle, collapse, expand and resize the sidebar. Try expand-on-hover when enabled. Use horizontal tabs and the standard tab strip menu. Verify the toolbar spans the content frame and both chat panels fit beside the page without an input or resize dead zone.
- [ ] Pin four tabs and check the two-column grid, favicon, audio or sharing alerts, context menus, unpinning, same- and cross-row dragging, link drops and additional pinned rows. Repeat with a split tab and a narrow rail.
- [ ] Create, name, color, collapse, expand, save, restore, focus, unfocus, reorder and close tab groups. Add, drag and remove group members. Use tab search, saved groups and all native group context actions.
- [ ] In New, check the divider and **New tab** after the last visible group and before subsequent loose tabs, including no groups, all groups, mixed order and group focus. Check Classic and collapsed footer placement. Click, keyboard-activate and right-click New tab. Check duplicate, reopen, hover close, active-tab focus, tab drag/drop and session restore.
- [ ] Check back, forward, reload, stop reload, Home when enabled and ordinary shortcuts. Type and paste in the omnibox, use suggestions, select and edit the real URL, and open Page Info, permissions and security indicators.
- [ ] Hover and keyboard-focus the address field. Check domain/title, bookmark, copy-link and more, including a bookmarked page, a long title, a blank tab, internal pages, narrow windows and popup dismissal. Switch off hover actions and verify standard page actions remain available.
- [ ] Pin and unpin extensions and toolbar actions. Open pinned extension popups and the extensions menu. Check downloads, media controls, avatar, bookmarks, side panel resize and app menu. Verify the panda opens Roo chat and **Chat** opens the AI provider panel, each with the appropriate active state.

### Roo chat and agent workflows

- [ ] Open, close and reopen the native Roo panel through the panda, keyboard shortcut and panel close button. Switch between tabs and windows with an open panel and verify its ownership. Check incognito notices, onboarding, provider setup and provider absence.
- [ ] Start a new conversation, load and delete a history item, search conversations and prior pages, and open settings and Appearance. Use site memory pause, the theme menu and startup prompt editing and retry. Confirm GitHub and existing settings links still open.
- [ ] Open **+** and use Tabs, Apps, Attach files, Point at an element, Workspace and Memory. Add and remove context for one tab and multiple tabs. Type @, filter GROUPS and TABS, select using keys and pointer and dismiss with Escape. Verify selecting a group attaches exactly the eligible tabs. Disable typed mentions and use the explicit Tabs picker again.
- [ ] Connect and authenticate an app or MCP server. Attach a supported file by picker, drag/drop and paste and remove it. Exercise invalid file and size errors. Point at an element, dismiss the menu while selection is pending, cancel a selection, and check the resulting note and image. Dismiss selected text and switch workspaces.
- [ ] Choose a configured provider and exercise Claude Code, Codex and OpenCode when installed. Change the model, return to the agent default, test a saved unavailable model, and reopen the conversation. Check Full access, Auto and Manual, permission approval and denial, agent questions and retry/error states.
- [ ] Grant, refuse and revoke microphone permission. Send, queue, steer immediately and stop a run. Verify goal changes, run timeline, replay and branch, and pending or abandoned queue items. Check transcript copy, edit and resend, read aloud and Save playbook via pointer and keyboard.
- [ ] Open files and tool output. Refresh, open, download and show an output file in its folder. Create and edit a scheduled task, a page watch and a playbook. View results, notifications and run history, and confirm only the intended profile sees them.

### AI chat and homepage

- [ ] Open **Chat** and switch among ChatGPT, Claude, Grok, Gemini and Perplexity. Check provider icons, names, selection tick, keyboard traversal and picker dismissal. Add and open a configured provider. Switch away and back to a signed-in provider and confirm its own navigation and session restore.
- [ ] Open the AI chat actions and use copy page, screenshot, refresh, open provider in new tab, next provider, pin or unpin and close. Reload the browser and check toolbar visibility and last selected provider. Try keyboard shortcuts as well as pointer controls.
- [ ] Open New tab in both Looks, verify the panda, centered prompt and suggestion chips, pick tabs, attach files and open Apps, Workspace and permissions. Verify focus, Shift+Enter, send, no-provider state and preserved draft behavior.
- [ ] Open the Agent picker above the composer. Confirm icon, label and chevron alignment. Use the Model picker to select an ACP model and submit immediately. Confirm the first turn uses that model and the selection follows the correct agent across surfaces. Check configured API-provider models and their settings link.
- [ ] Use recents, scheduled results, starter items, customization and the import hint. Verify back/forward navigation, tab context, draft/file handoff and a bookmarked internal Roo route still work.
