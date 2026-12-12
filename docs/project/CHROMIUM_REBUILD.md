# Rebuilding the browser

Since 0.0.182 Roo's browser is built from source on macOS and Windows: the
patch series in `packages/browser` applied to Chromium
(`packages/browser/CHROMIUM_VERSION`, base commit in
`packages/browser/BASE_COMMIT`) and compiled. Package the macOS app with
`ROO_BROWSER_APP=/path/to/Roo.app packaging/macos/build-macos.sh`; Windows is
below. `build-macos.sh` without `ROO_BROWSER_APP` still falls back to the pinned
upstream BrowserOS DMG, which releases no longer use.

## What the series changes for Roo

- **Name.** The browser is Roo everywhere a person sees it: the product strings
  in `chrome/app/chromium_strings.grd`, `settings_chromium_strings.grdp`,
  `components/components_chromium_strings.grd` and
  `extensions/strings/extensions_chromium_strings.grdp` (bos_build's
  `string_replaces` step, every locale), the `BRANDING` and updater branding
  files under `chromium_files/products/browseros`, the About page, the error
  pages ("This page has been blocked by Roo") and the icons, which come from
  the Roo panda in `packaging/macos/assets`.
- **Windows identity** (`chrome/install_static/chromium_install_modes.h`):
  user data in `%LOCALAPPDATA%\Roo\User Data`, registry key
  `HKCU\Software\Roo`, app name "Roo". The AppUserModelID base `Roo-Browser`,
  the ProgIDs `RooBrHTML` / `RooBrPDF` and the URL scheme `roo-browser` are
  the values earlier Roo installs already registered, so taskbar pins and file
  associations carry over. Externally installed extensions are read from
  `HKCU\Software\Roo\Extensions` instead of Google Chrome's key.
- **No BrowserOS services.** Usage metrics (PostHog) and crash upload
  (Sentry) are gone; the extension API's `logMetric` stays as a no-op so the
  API does not change. The BrowserOS onboarding page and its first-run flow
  are gone; Roo's extension opens its own setup page. Every `cdn.browseros.com`
  URL is gone: the extension and update feeds are empty, the server's
  over-the-air updater is off, and Sparkle / WinSparkle are not built
  (`bos_build/config/gn/flags.*.gn`). The second product (BrowserClaw) is
  gone; Roo keeps its behaviour.
- **Interface names.** Switches are `--roo-*` (`chrome/browser/roo/core/roo_switches.h`),
  the extension API is `chrome.roo` behind the `roo` permission, with
  `chrome.sidePanel.rooToggle` / `rooIsOpen` and `getRooVersionNumber`, WebUI
  hosts are `chrome://roo/*`, prefs are `roo.*`, the sidecar key is
  `instance.roo_version`, bundled extensions live in `roo_extensions`, and the
  server binary is `roo-server`.
- **Old profiles.** At startup the browser moves every value stored under
  `browseros.*` (profile and Local State) to the `roo.*` pref with the same
  path, when that pref has no value yet and the type matches, then clears the
  old values (`browseros::MigrateLegacyPrefs`, `chrome/browser/roo/core/roo_prefs.cc`).
  The product state folder is `ROO_BROWSER_DIR`, default `~/.roo-browser`; the
  old `BROWSEROS_DIR` and `~/.browseros` are read as a fallback.

C++ identifiers (`BrowserOSServerManager`, the `browseros::` namespace and so
on) keep their names. In a release binary they appear only as RTTI type names
and as the function names `base::Location` records;
`packaging/windows/tools/rebrand-windows.py verify-roo` allows those and lists
them, together with the three old names the migration reads.

## Roo Assistant component

Chromium registers Roo Assistant at startup for regular macOS and Windows
profiles. The installer places the extension in `roo_assistant` under
`Browser.app/Contents/Resources` on macOS and alongside `RooNav.exe` on Windows.
Chromium checks the manifest's public key produces
`iabchgbhjfnkjmbmhcncfjmjbdiomica` before registering it as a component. The
assistant uses `chrome.roo` and its existing side panel, and the launcher keeps
the loopback CDP connection for the agent server.

Chromium loads the component before loading saved extensions. For profiles
with a previous unpacked or command-line install under the same ID, it clears
the old disable reasons, refreshes the extension service worker and writes
the component install metadata in place. The origin stays the same, so
`chrome.storage` and other profile data stay with the extension. This path
does not invoke Chromium's uninstall or data deletion code.

The legacy CRX catalog remains empty and its placeholder ID stays separate.
On the macOS upstream fallback, the launcher still loads the extension from
the outer app's `Contents/Resources/extension` with the upstream
`chrome.browserOS` API.

## Building on Windows

Needs depot_tools, Visual Studio 2022 with the C++ workload and the Windows
SDK version Chromium asks for (10.0.28000 for Chromium 155, with the Debugging
Tools). Compile at about `-j 6` on a 16 GB machine; more can run it out of
memory.

```powershell
# Stage the Windows server artifact where copy_resources.yaml expects it:
#   packages/browser/resources/binaries/roo_server/windows-x64/resources/...
# (unzip roo-server-resources-windows-x64.zip there; the folder is ignored).
cd packages\browser
uv run browseros build -m chromium_replace,string_replaces,series_patches,patches,resources,configure `
  -t release -a x64 -S D:\src\chromium\src
ninja -C D:\src\chromium\src\out\Default_browseros_x64 -j 6 chrome mini_installer
```

The `mini_installer` target writes `chrome.7z` next to it. Package it with:

```powershell
packaging\windows\build-windows.ps1 -BrowserArchive D:\src\chromium\src\out\Default_browseros_x64\chrome.7z
```

`build-windows.ps1` checks for the component, verifies the empty CRX
catalog, renames `chrome.exe` to `RooNav.exe`, drops the browser's own server
folder (Roo ships its server separately), stamps version resources and icons,
and fails if `verify-roo` finds any BrowserOS, BrowserClaw, telemetry or
`browseros.com` string outside the listed exceptions.

## Changing the series

The patches are per-file diffs against the base commit. After editing the
Chromium tree, regenerate each changed file's patch with
`git diff --full-index <base> HEAD -- <file>`, delete the patch of a file that
went back to the base, and keep `chromium_patches/.features.yaml` listing every
patch. Applying the whole series to a clean tree with the command above and
diffing it against the edited tree is the check that nothing was missed.
