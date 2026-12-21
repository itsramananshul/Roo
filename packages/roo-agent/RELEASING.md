# Releasing Roo

Roo updates itself from **GitHub Releases** on `itsramananshul/Roo`. A running Roo
asks the public GitHub API for the newest published release, compares its tag
with the installed version, and offers to download and install the matching
installer. Users' data in `~/Library/Application Support/Roo` (macOS) is never
touched by an update; only the app bundle is replaced.

This file covers what a release must contain for that to work. The updater code
is in `apps/server/src/lib/updates/` (server) and `apps/app/screens/updates/`
(settings page).

## 1. How the updater decides

| Field | Source |
| --- | --- |
| Repository | `itsramananshul/Roo`; override with the `ROO_UPDATE_REPO=owner/name` environment variable on the server. |
| Latest | `GET https://api.github.com/repos/<repo>/releases/latest`: the newest **published, non-draft, non-prerelease** release. Tags `v0.0.170` and `0.0.170` both work. |
| Installed (`current`) | 1. `CFBundleShortVersionString` in the running `Roo.app/Contents/Info.plist`, if present. 2. Otherwise the server binary's compiled version, which is the `version` field of `apps/server/package.json` at build time. 3. Otherwise unknown. |
| Installer | The release asset named for this machine (below). |
| Integrity | The download must match the asset's size, and its SHA-256 when the GitHub API returns a `digest` for the asset. |

The check is cached for an hour (`GET /updates/status?refresh=1` bypasses the
cache). If GitHub cannot be reached or rate-limits the request, the status is
"unknown" with the error shown; it is never reported as "up to date".

Drafts and pre-releases are ignored. To test a release on your own machine
first, publish it as a pre-release, install it by hand, then flip it to a full
release.

## 2. Asset names

`<ver>` is the version **without** the leading `v` (tag `v0.0.170` → `0.0.170`).
Names are matched exactly (case-insensitive), so an asset for another version
or architecture is never picked.

| Platform | Canonical name | Also accepted |
| --- | --- | --- |
| macOS, Apple Silicon | `Roo-<ver>-arm64.dmg` | `Roo-<ver>-macOS-arm64.dmg` |
| macOS, Intel | `Roo-<ver>-x64.dmg` | `Roo-<ver>-macOS-x64.dmg` |
| Windows x64 (also runs on Windows on ARM) | `Roo-<ver>-x64-setup.exe` | `RooSetup-<ver>.exe`, `Roo-<ver>-Windows-x64-Setup.exe` |

The macOS DMG must contain `Roo.app` at the volume root with
`CFBundleIdentifier` = `com.roo.app` and an executable
`Contents/Resources/launch.sh`. The install helper refuses any other DMG before
it quits Roo.

## 3. Bump the version

The version is stamped in several places today. They must all agree, or the
updater will keep offering the release you just installed.

1. `apps/server/package.json` → `"version"`. This is what the server reports
   as `current` (via `__ROO_VERSION__`).
2. `apps/app/package.json` → `"version"` (the extension's manifest version).
3. `packaging/macos/build-macos.sh` → `ROO_VERSION` and `EXTENSION_VERSION`.
   The script stamps `ROO_VERSION` into the DMG name, `server.config.json` and
   the outer `Roo.app`'s `CFBundleShortVersionString`/`CFBundleVersion`, and it
   refuses to build when the server artifact or the extension build reports a
   different version.

The extension's own version (`apps/app/package.json`, manifest) is separate and
is not used by the updater.

## 4. Build the macOS DMG

The script is `packaging/macos/build-macos.sh` at the repository root; its
README has the details. On an Apple Silicon Mac:

1. Build the server and the extension:

   ```sh
   cd packages/roo-agent
   bun scripts/build/server.ts --target=darwin-arm64 --ci
   (cd apps/app && bun run build)
   ```

2. Copy `dist/prod/server/roo-server-resources-darwin-arm64.zip` to
   `packaging/macos/assets/` and set `SERVER_ZIP_SHA256` in `build-macos.sh`
   to its `shasum -a 256` (the script prints it and stops when it differs).
3. Build the release DMG with the browser's current identity kept:

   ```sh
   cd packaging/macos
   ROO_KEEP_BROWSER_IDENTITY=1 ./build-macos.sh
   ```

   Output: `dist/Roo-<ver>-arm64.dmg`, already the canonical asset name.

Why the identity is kept: the in-app updater installs the release DMG over
existing installs. The full rebrand (a plain `./build-macos.sh`) renames the
browser's keychain entry, and an existing install cannot decrypt its saved
logins and cookies until `tools/rebrand-migrate.sh` has run once with the user
there to approve the keychain prompt. Ship the rebranded browser only once that
migration is part of the update.

The extension is loaded unpacked under the fixed id
`iabchgbhjfnkjmbmhcncfjmjbdiomica`, which every macOS Roo has used, so its
storage survives updates.

Smoke-test the DMG before publishing: start the browser from a copy of
`Roo.app` with a throwaway `--user-data-dir` and `--use-mock-keychain`, and the
server with a throwaway `ROO_DIR`; check `/health`, that
`chrome-extension://iabchgbhjfnkjmbmhcncfjmjbdiomica/app.html` renders, and
that it can fetch from the server.

## 5. Build the Windows installer

On a Windows 10/11 x64 machine, follow `packaging/windows/README.md`:

1. Build the server with `bun scripts/build/server.ts --target=windows-x64 --ci`
   from the bumped `apps/server/package.json`, copy
   `dist/prod/server/roo-server-resources-windows-x64.zip` to
   `packaging/windows/assets/`, and pin its hash in `build-windows.ps1`.
2. Build the extension (`bun run build` in `apps/app`).
3. Run `packaging/windows/build-windows.ps1`. It takes the version from
   `packaging/macos/build-macos.sh` and writes
   `packaging/windows/dist/Roo-<ver>-x64-setup.exe`.

The in-app updater downloads that file to `%LOCALAPPDATA%\Roo\updates`
(override with `ROO_UPDATES_DIR`) and starts a hidden helper
(`src/lib/updates/windows-install-helper.ts`). The helper closes Roo, runs the
setup program with `/VERYSILENT` over the install folder (`/CURRENTUSER` for a
per-user install; `/ALLUSERS` elevated through UAC for an install under
`Program Files`), checks the installed version and relaunches Roo. It refuses
a setup program whose product name is not `Roo`. The default install is
per-user; "Install for all users" installs to `C:\Program Files\Roo` and
registers the browser in HKLM (what 1Password on Windows requires). Both modes
leave the user's data folder (`%LOCALAPPDATA%\Roo`) alone.

## 6. Publish the GitHub release

`gh` is optional; the web UI works:

1. Tag the commit: `git tag v<ver> && git push origin v<ver>`.
2. On GitHub → Releases → *Draft a new release*: choose tag `v<ver>`, title
   `Roo <ver>`, and write the notes in Markdown. The notes are shown verbatim in
   Roo's Updates page.
3. Attach `Roo-<ver>-arm64.dmg` (and `Roo-<ver>-x64.dmg` if built) and
   `RooSetup-<ver>.exe`.
4. Leave *Set as a pre-release* unchecked and *Set as the latest release*
   checked, then *Publish*. A draft or pre-release is invisible to the updater.

GitHub records a SHA-256 `digest` for uploaded assets; Roo verifies it when
present. Never replace an asset in a published release with different bytes:
installs in progress would fail verification. Publish a new version instead.

Check the result without installing anything:

```sh
curl -s https://api.github.com/repos/itsramananshul/Roo/releases/latest \
  | grep -E '"tag_name"|"name": "Roo|"digest"'
```

On a machine running the previous version, *Settings → Updates → Check now*
should show the new version and its notes.

## 7. What happens on install (macOS) and how to roll back

`POST /updates/install` writes `roo-install-helper.sh` into
`~/Library/Application Support/Roo/updates/` and starts it detached. The helper:

1. Mounts the DMG read-only and verifies the new `Roo.app` (bundle id,
   `launch.sh`). A bad DMG stops here; Roo keeps running.
2. Asks Roo's browser to quit (SIGTERM), waits up to 60 s for every process
   running from the bundle (browser, server, `launch.sh`) to exit, then
   escalates.
3. Moves the running bundle (wherever it is, not only `/Applications`) to
   `<bundle>.previous`, copies the new one in with `ditto`, verifies it and
   clears the quarantine attribute.
4. Unmounts, deletes the DMG and reopens Roo.

If the copy or verification fails, it restores `<bundle>.previous` and reopens
the old version. The outcome is in `updates/last-install.json` and
`updates/install.log`, and the Updates page reports a failed attempt.

To roll back by hand: quit Roo, delete `Roo.app`, rename `Roo.app.previous` to
`Roo.app`.
