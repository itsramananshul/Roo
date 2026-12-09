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
| Windows | `RooSetup-<ver>.exe` | `Roo-<ver>-Windows-x64-Setup.exe` |

The macOS DMG must contain `Roo.app` at the volume root with
`CFBundleIdentifier` = `com.roo.app` and an executable
`Contents/Resources/launch.sh`. The install helper refuses any other DMG before
it quits Roo.

## 3. Bump the version

The version is stamped in several places today. They must all agree, or the
updater will keep offering the release you just installed.

1. `apps/server/package.json` → `"version"`. This is what the server reports
   as `current` (via `__BROWSEROS_VERSION__`).
2. **External packaging** `build-macos.sh` → `ROO_VERSION="…"` (names the DMG).
3. **External packaging** `build-macos.sh` → the `"browseros_version": "…"`
   literal inside the `launch.sh` heredoc (written to `server.config.json`;
   informational, but keep it equal).
4. Optional but recommended: stamp `CFBundleShortVersionString` on the outer
   `Roo.app` (see section 7). Once present it becomes the source of `current`.

The extension's own version (`apps/app/package.json`, manifest) is separate and
is not used by the updater.

## 4. Build the macOS DMG

The macOS packaging script is **not in this repository**. It lives in the
owner's kit at:

```
/Users/onshi/Roo-kit3/packaging/macos/build-macos.sh   (README.md, INSTALL-ON-MAC.md beside it)
```

Steps, on an Apple Silicon Mac:

1. Build the server for macOS from this package:

   ```sh
   cd packages/browseros-agent
   bun scripts/build/server.ts --target=darwin-arm64 --ci
   ```

   The artifact is `dist/prod/server/browseros-server-resources-darwin-arm64.zip`.
   Check that its `artifact-metadata.json` says the new version:
   `unzip -p dist/prod/server/browseros-server-resources-darwin-arm64.zip artifact-metadata.json | head -3`.
2. Copy it to `…/packaging/macos/assets/browseros-server-resources-darwin-arm64.zip`
   and update `SERVER_ZIP_SHA256` in `build-macos.sh`
   (`shasum -a 256 <zip>`).
3. Bump `ROO_VERSION` and the `browseros_version` literal (section 3).
4. Run `./build-macos.sh`. Output: `dist/Roo-<ver>-arm64.dmg`, which is already
   the canonical asset name.

Caveat: the installed 0.0.169 `Roo.app` does not match what `build-macos.sh`
writes today. Its `launch.sh` loads an unpacked extension from
`Contents/Resources/extension` (`--load-extension`) and trusts origin
`chrome-extension://iabchgbhjfnkjmbmhcncfjmjbdiomica`, while the script's
heredoc installs `roo.crx` into the framework, has no `--load-extension`, and
trusts `…ljjkjdepjbhlhpenddldhcilghgpbjhl`. Bring the script in line with the
layout you actually ship before building a release, or the update will swap the
extension the user is running.

Smoke-test the DMG on a machine (or a copy of `Roo.app` in another folder)
before publishing.

## 5. Build the Windows installer

There is no Windows packaging in this repository, and the external kit has only
`packaging/macos` (no `packaging/windows`). The existing `RooSetup-0.0.169.exe`
was produced outside both. Whatever builds it must:

1. Use a server built with `bun scripts/build/server.ts --target=windows-x64 --ci`
   from the bumped `apps/server/package.json`.
2. Produce `RooSetup-<ver>.exe`.
3. Close a running Roo (or tell the user to) before replacing files, and leave
   the user's data folder alone. The updater only launches the installer and
   then shuts the Roo server down; the installer does the replacing.

Downloaded installers go to `%LOCALAPPDATA%\Roo\updates` (override with
`ROO_UPDATES_DIR`).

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

## 8. Recommended changes to the external packaging

Not applied (the script lives outside this repo); listed so `current` stays
right after every update:

- Derive the `browseros_version` literal in the `launch.sh` heredoc from
  `ROO_VERSION` instead of a second hard-coded value (the heredoc is quoted, so
  substitute it after writing, e.g. with `sed`).
- Stamp the outer app:
  `plutil -replace CFBundleShortVersionString -string "$ROO_VERSION" "$OUTER_PLIST"`
  (and `CFBundleVersion`). The updater then reads the version of the bundle it
  replaces, independent of the server artifact.
- Fail the build when the pinned server zip's `artifact-metadata.json`
  `version` differs from `ROO_VERSION`. A DMG shipped with the previous server
  would report the old version and be offered again forever.
