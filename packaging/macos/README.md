# Roo for macOS

`build-macos.sh` builds the arm64 Roo app and its DMG from the prebuilt
Chromium 155.0.8318.26 browser (upstream release 0.52.1.1), the Roo extension
and the native agent server built from this checkout, and a launcher that keeps
the server alive while the browser is open.

Run it on an Apple Silicon Mac.

## Requirements

- Apple Silicon Mac (M1 or later). The browser build is arm64 only.
- macOS 13 (Ventura) or later.
- About 2 GB of free disk space.
- Bun, to build the extension and the server.
- Xcode command line tools for `swiftc` (the on-device speech helper). Without
  them the build still succeeds, with no voice input.
- Internet access on the first build: the 168 MB browser DMG is downloaded once
  and cached in `build/cache/`.

If Xcode's `actool` is installed, the script also rebuilds `Assets.car` with the
Roo icon; otherwise it falls back to `app.icns`.

## Build

```sh
cd packages/roo-agent
bun scripts/build/server.ts --target=darwin-arm64 --ci
cp dist/prod/server/roo-server-resources-darwin-arm64.zip ../../packaging/macos/assets/
(cd apps/app && bun run build)

cd ../../packaging/macos
./build-macos.sh            # or: ./build-macos.sh /path/to/the/cached/browser.dmg
```

The server artifact is pinned: the script prints the zip's hash and stops until
`SERVER_ZIP_SHA256` at its top matches it, so a stale server cannot ship. The
extension's version must equal `EXTENSION_VERSION`. Bump `ROO_VERSION`,
`EXTENSION_VERSION`, `apps/app/package.json` and `apps/server/package.json`
together.

The result is `dist/Roo-<ROO_VERSION>-arm64.dmg`.

**Releases use Roo's own browser build**, not the default upstream DMG: build the
release DMG with `ROO_BROWSER_APP=/path/to/out/Default_browseros_arm64/Roo.app
./build-macos.sh` (see [Roo Assistant](#roo-assistant)). Before publishing, check
that the DMG's `Browser.app` has the same bundle id and Chromium version as the
previous release; a DMG built from the upstream default ships a different browser.

`assets/roo-server-resources-darwin-arm64.zip` is a build output and is not
committed; the paks, icons and logos in `assets/` are.

### Updating an existing install without the keychain migration

The full build renames the browser's bundle id and its keychain entry (see
step 5b below). An existing install then needs `tools/rebrand-migrate.sh` once,
with someone at the Mac to approve the keychain prompt, or saved logins and
cookies cannot be decrypted. To update an install when nobody can approve that,
build with the browser's current identity kept:

```sh
ROO_KEEP_BROWSER_IDENTITY=1 ./build-macos.sh
```

## Install

Open the DMG and drag **Roo** to Applications. Double-click Roo. On the first
launch macOS may say the app is from an unidentified developer: right-click Roo,
choose Open, then confirm (on recent macOS: System Settings → Privacy & Security
→ Open Anyway). The app is signed with a certificate kept on the build Mac, not
with an Apple Developer certificate, and is not notarized.

Because every build is signed with the same certificate, macOS keeps the
permissions you grant (microphone, speech recognition, access to other apps'
data, Full Disk Access) across updates. The one exception is the keychain entry
the browser keeps its storage key in: the keychain tracks apps without an Apple
team by their exact build, so after each update macOS asks once whether the
browser may use it. Choose **Always Allow**.

The first run opens the assistant's setup page, where you pick a model provider
or a CLI agent (Claude Code, Codex, Gemini, OpenCode).

## Where Roo keeps its data

```
~/Library/Application Support/Roo/
  profile/    browser profile (history, logins, tabs, extension storage)
  data/       server state (db/roo.sqlite: conversations, providers, memory)
  logs/       launcher.log, server.log
  server.config.json
  old-logs-cleared   logs of 0.0.200 and earlier still to be cleared, or "all cleared"
```

Updates keep all of it. Deleting that folder resets Roo to a first run. To
uninstall, quit Roo, delete `/Applications/Roo.app`, and delete that folder.

## Roo Assistant

The staged manifest uses a fixed public key that produces the ID
`iabchgbhjfnkjmbmhcncfjmjbdiomica`. The ID is shared with Windows and keeps the
existing profile's extension storage and settings when the browser changes.

Pass `ROO_BROWSER_APP=/path/to/Roo.app` to package a release build of Roo's
Chromium. The script installs Roo Assistant as a component in
`Browser.app/Contents/Resources/roo_assistant` and uses its `chrome.roo` API.
It uses the source browser's own branding and resource paks.

To ship an extension, server or launcher change without rebuilding Chromium,
pass `ROO_PREBUILT_BROWSER_APP=/path/to/Browser.app` with the inner
`Browser.app` copied out of a published Roo DMG. That browser is reused as-is;
the extension, server, launcher, plist, icon, bundled Python and signing are
still built fresh from this checkout. The browser bundle id and Chromium
version in the resulting DMG stay the same as the published release.
Xcode's Swift compiler can change between releases. To ship the published
`roo-transcribe` and `roo-ocr` unchanged too, pass
`ROO_PREBUILT_NATIVE_DIR=/path/to/Roo.app/Contents/Resources/server/resources/bin`.

The default still uses the pinned upstream DMG. Its launcher loads the
extension from the outer app's `Contents/Resources/extension`, with
`DisableLoadExtensionCommandLineSwitch` and `ExtensionDisableUnsupportedDeveloper`
disabled. That build uses `chrome.browserOS`. Its catalog ID is patched to
`ljjkjdepjbhlhpenddldhcilghgpbjhl` so the upstream browser permits the
command-line extension.

## What the script changes

1. Copies the source-built app when supplied. For the fallback, it verifies the
   browser DMG's SHA-256 and copies the app out of it.
2. For the fallback, patches the catalog ID in the framework binary and
   empties the bundled extension list.
3. For the fallback, installs four prebuilt, rebranded resource paks from `assets/paks/` after
   checking the untouched files against `assets/paks/manifest.json`: the About
   row and link (`resources.pak`), the 1x/2x logos, and the English strings.
   Any other browser build fails the hash check instead of shipping half-branded.
4. Names the app Roo, disables the Sparkle updater keys, installs `Roo.icns`, and
   removes the unused bundled server.
5. For the fallback, rebrands the browser bundle with `tools/rebrand-browser.py`: removes the crash
   reporter, renames the executable, framework, helpers and bundle ids to
   "Roo Navigator" / `com.roo.browser.navigator`, renames the keychain entry to
   "Roo Browser Safe Storage", neutralises the upstream telemetry and update
   endpoints, and rewrites menu and UI strings. Skipped with
   `ROO_KEEP_BROWSER_IDENTITY=1`.
6. Copies the extension build into the directory above with the fixed key,
   unzips the server into `Contents/Resources/server`, and compiles
   `roo-transcribe` (push-to-talk) into `server/resources/bin`.
7. Writes `launch.sh`, stamps the version into the launcher and `Info.plist`, and
   adds the speech-recognition and microphone usage strings.
8. Makes `tools/browser-launcher.c` the browser bundle's executable. Started
   with `--user-data-dir` (by `launch.sh`, or the browser relaunching itself)
   it runs the real browser executable unchanged; opened any other way (a Dock
   item kept from a running Roo, Finder, Spotlight) it opens Roo.app instead,
   so the browser never starts on a blank default profile. An installed web app
   opened while Roo is closed also starts Roo.app this way, without a browser
   window of its own.
9. Signs everything inside-out (`tools/sign-browser.sh`) and verifies it, with
   the "Roo Code Signing" certificate from `tools/signing-identity.sh`. That
   script creates the certificate on first use in its own keychain under
   `~/Library/Application Support/Roo Build/signing` (never the login keychain;
   it is not added to the search list). Keep that folder: a build signed with a
   new certificate makes macOS ask for each permission once more.
   `ROO_SIGN_IDENTITY=-` signs ad hoc instead.
10. Wraps it in `Roo.app`, an AppleScript applet that runs `launch.sh`, and builds
    the DMG.

At runtime the launcher starts the browser with CDP on 9311 and the server on
9216 (or the next free ports), the upstream server and updaters disabled, the
extension catalog URL blanked, and the upstream telemetry hosts mapped to
`~NOTFOUND`. It then starts the server with `ROO_DIR` pointing at `data/`, opens
the setup page while nothing is configured, and stops the server when the
browser closes.

After an update, the updater leaves an empty `restore-tabs-once` file in
`profile/`. The next start deletes it and passes `--roo-restore-tabs-once`, so
the open windows and tabs come back whatever **On startup** says. The switch is
part of the browser: with `ROO_PREBUILT_BROWSER_APP` or the upstream DMG, use a
browser built with it, because an older one ignores it.

## Updating the browser build

The browser version is pinned at the top of `build-macos.sh` (`BROWSER_VERSION`)
together with the DMG's SHA-256. A newer browser build is not just a version
bump: resource numbers and strings can change, so the four paks must be rebuilt
from that DMG and `manifest.json` updated before the script will accept it:

```bash
# extract the four untouched paks from the new DMG into a folder:
#   resources.pak  chrome_100_percent.pak  chrome_200_percent.pak  locale.pak
python3 tools/make-paks.py --source-dir <folder> \
  --logo-1x assets/paks/logos/1x-14307.png \
  --logo-2x assets/paks/logos/2x-14307.png \
  --out assets/paks
```

`make-paks.py` re-serialises each source pak and aborts unless every byte
matches, so it cannot silently write a broken pack. The trap it guards against:
the resource table has `resource_count + 1` entries, the last of which is
`{id 0, total file length}`. Keep those six bytes verbatim and a rebuilt pak
still round-trips byte-identically while being wrong, because the length goes
stale, and Chromium refuses it at launch with "Data pack file corruption".
Paste the hashes it prints into `build-macos.sh` and `manifest.json`.

## Troubleshooting

- **"Roo is damaged" or Gatekeeper refuses to open it.** Remove the quarantine
  flag: `xattr -dr com.apple.quarantine /Applications/Roo.app`, or right-click
  the app and choose Open (on macOS 15 or later: System Settings → Privacy &
  Security → Open Anyway).
- **The panel cannot reach the server.** Check
  `~/Library/Application Support/Roo/logs/server.log`. The launcher picks the
  next free port if 9216 is taken.
- **Every Roo page shows `ERR_BLOCKED_BY_CLIENT`.** The framework was patched
  with the extension's own id; see "The extension's id".
- **Saved logins are gone after a full (rebranded) build.** The keychain entry
  was renamed; run `tools/rebrand-migrate.sh` once and approve the prompt.
- **The build fails on `codesign`.** Run `codesign --verify --deep
  build/stage/Roo.app` to see which nested bundle failed; a partial copy usually
  means the DMG was still mounted or the disk was full.
- **The browser opened on a blank profile with an upstream welcome screen.**
  Something started the inner Browser.app directly in a build without the
  launcher (before 0.0.171). Remove any Dock item that points inside Roo.app
  and open Roo.app itself; your profile is untouched.
- **The old icon or name is still showing.** Finder and the Dock cache icons:
  `killall Finder` and `killall Dock`.
