# Roo for Windows

`build-windows.ps1` builds Roo for Windows x64 and its installer,
`dist\Roo-<version>-x64-setup.exe` (per-user by default, optionally for all
users). Since 0.0.182 it packages Roo's own
browser, compiled from Chromium source with the patch series in
`packages/browser`. The browser comes in as `chrome.7z`, the payload the
Chromium build writes next to `mini_installer.exe`; how to build it is in
`docs/project/CHROMIUM_REBUILD.md` ("Building on Windows").

The version comes from `ROO_VERSION` in `packaging/macos/build-macos.sh`, so
both platforms ship the same release number.

## Requirements

- Windows 10 or 11, x64, with Windows PowerShell 5.1 (built in).
- Python 3.8+ and Node.js on `PATH` (the pak tools; Node decompresses the
  brotli resources).
- The .NET Framework 4 compiler that ships with Windows
  (`%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`). It builds the
  launcher.
- Inno Setup 6 for the installer. An installed copy is used if there is one;
  otherwise the script sets up its own (below). Not needed with `-StageOnly`.
- Bun, to build the server and the extension.

- `chrome.7z` from a Roo Chromium build (see above).

The first run downloads, and checks against pinned SHA-256 hashes:
- 7-Zip 26.06 (`7zr.exe`, then `7z.exe` from the official x64 package);
- rcedit 2.0.0;
- uv 0.13.10;
- whisper.cpp build b5907 (`whisper-bin-x64.zip`, CPU) and the
  `ggml-base-q5_1.bin` model (60 MB), voice input's on-device engine;
- Microsoft's Visual C++ runtime 14.52.37029, which whisper.cpp needs and
  Windows does not include;
- Inno Setup 6.7.3, only when no Inno Setup 6 is installed. Its own installer
  then runs with `/PORTABLE=1` into the cache: no uninstaller, no Apps entry,
  no shortcuts.

All of these are cached in `build\cache` (see `-CacheDir`).

## Build

From `packages/roo-agent`:

```powershell
bun install
bun scripts/build/server.ts --target=windows-x64 --ci
Copy-Item dist\prod\server\roo-server-resources-windows-x64.zip ..\..\packaging\windows\assets\
cd apps\app; bun run build; cd ..\..
```

Then, in `packaging\windows`:

```powershell
.\build-windows.ps1 -BrowserArchive <out>\chrome.7z              # build dist\Roo-<version>-x64-setup.exe
.\build-windows.ps1 -BrowserArchive <out>\chrome.7z -StageOnly   # stage only, into build\stage\Roo
```

The server artifact is pinned by hash (`$ServerZipSha256`). After a rebuild,
the script stops and prints the new hash. Check it is a fresh build of this
checkout, then paste it in. The script also refuses an artifact or an
extension whose version is not `ROO_VERSION`.

Or let the script build both from this checkout (after `bun install` in
`packages/roo-agent`):

```powershell
.\build-windows.ps1 -BrowserArchive <out>\chrome.7z -BuildServer -BuildExtension
```

A server built this way is checked by version, not by the pin.

Options:

| Option | Default | Use |
| --- | --- | --- |
| `-BrowserArchive <path>` | `$env:ROO_BROWSER_ARCHIVE` | Required: `chrome.7z` from Roo's Chromium build. |
| `-BuildServer` | off | Build the windows-x64 server first and use it. |
| `-ServerZip <path>` | `assets\roo-server-resources-windows-x64.zip` | A server artifact built elsewhere (see the pin rules below). |
| `-BuildExtension` | off | Run `bun run build` in `apps\app` first. |
| `-ExtensionBuild <path>` | `$env:ROO_EXTENSION_BUILD`, else `apps\app\dist\chrome-mv3` | A built extension folder. |
| `-WorkDir <path>` | `$env:ROO_WIN_WORK_DIR`, else `build` | Extraction and staging. |
| `-CacheDir <path>` | `$env:ROO_WIN_CACHE_DIR`, else `<WorkDir>\cache` | Pinned downloads. |
| `-OutDir <path>` | `$env:ROO_WIN_OUT_DIR`, else `dist` | The installer. |
| `-ReleaseTag <tag>` | `$env:GITHUB_REF_NAME` on a tag build | Fails unless it is `v<ROO_VERSION>`. |
| `-StageOnly` | off | Stop after staging. |

The script never prompts. Any failure exits with code 1; in GitHub Actions it
also shows up as an error annotation. At the end it prints the installer's
path, size and SHA-256.

## Building in CI

To build the Windows installer for every release, on a GitHub Actions
`windows-latest` runner, triggered when a release is published:

```yaml
- uses: actions/checkout@v4
  with: { ref: '${{ github.event.release.tag_name }}' }
- uses: oven-sh/setup-bun@v2
- run: bun install --frozen-lockfile
  working-directory: packages/roo-agent
- id: build
  shell: pwsh
  run: >
    packaging/windows/build-windows.ps1 -BrowserArchive "$env:ROO_BROWSER_ARCHIVE"
    -BuildServer -BuildExtension -ReleaseTag '${{ github.event.release.tag_name }}'
- run: gh release upload '${{ github.event.release.tag_name }}' '${{ steps.build.outputs.setup }}'
  env: { GH_TOKEN: '${{ github.token }}' }
```

This is only an outline; the real workflow file is not in this branch. A
hosted runner can't compile Chromium, so `chrome.7z` has to come from a
separate Chromium build.

- The runner already has Python, Node, curl and the .NET Framework compiler.
  If Inno Setup 6 is not installed, the script sets up the pinned portable copy
  itself.
- With `-ReleaseTag` (or on a tag push, from `GITHUB_REF_NAME`), the build fails
  unless the tag is `v<ROO_VERSION>`. The server artifact must report that same
  version, and the extension too.
- The step outputs `setup` (the installer's full path) and `sha256`, written to
  `GITHUB_OUTPUT`.
- Caching `packaging/windows/build/cache` (or `-CacheDir`) saves the pinned
  tool downloads; everything in it is hash-checked on each run.

**Pin rules for the server.** The pinned hash protects local builds from a stale
artifact. A server built in the same run cannot be stale, so it is checked
another way:
- With `-BuildServer`, the script builds it itself, after deleting the old zip.
- With `-ServerZip`, an unpinned zip is accepted only on a GitHub Actions runner
  (`GITHUB_ACTIONS=true`) and only if it was written after the checkout (newer
  than `build-windows.ps1`). On a fresh runner that means an earlier step of the
  same job built it from the same commit. Don't restore it from a cache.

In every case, the script checks:
- each file in the zip against the hashes in its `artifact-metadata.json`;
- that the artifact's target is `windows-x64`;
- that its version is `ROO_VERSION`.

## What the script does

1. **Downloads.** Fetches and hash-checks 7-Zip, rcedit, uv, whisper.cpp,
   its model, the Visual C++ runtime and, when none is installed, Inno Setup.
   With `-BuildServer` or `-BuildExtension`, it first builds those from this
   checkout.
2. **Extracts.** Unpacks the browser from `chrome.7z` with 7-Zip into
   `build\stage\Roo\browser`.
3. **Checks the extension catalog and component.** In `chrome.dll`, it checks
   for the unused CRX catalog slot (`gjohmeciopdblcfajhhmcimkbclfaefi`) and the
   Roo Assistant component ID.
4. **Checks the CRX catalog.** It verifies that `bundled_extensions.json` is
   empty and the browser ships no bundled CRX files.
5. **Prepares the browser** with `tools\rebrand-windows.py stage`: renames
   `chrome.exe` to `RooNav.exe` (and the references to it inside the
   binaries), and removes the browser's own server folder and the Start-tile
   images. Roo ships its server separately.
6. **Stamps the version resources.** rcedit sets Company, Product and
   Description to "Roo" on every browser exe and dll, and the Roo icon on the
   exes.
   - File and product versions stay as they are: the browser finds its
     version folder from its own version resource.
   - Third-party libraries (Direct3D, Vulkan, SwiftShader) keep their makers'
     names.
7. **Checks the names** with `tools\rebrand-windows.py verify-roo`. The build
   fails on any BrowserOS or BrowserClaw name, or a `posthog.com` or
   `sentry.io` string, outside a short list of allowed exceptions, which it
   prints.
8. **Adds Roo Assistant** in `browser\roo_assistant\` beside `RooNav.exe`.
   The fixed manifest key keeps the ID `iabchgbhjfnkjmbmhcncfjmjbdiomica` and
   the manifest grants the `roo` permission for `chrome.roo`.
9. **Adds the agent server** in `server\resources\bin\roo-server.exe`, with
   its version resource set to the release version.
10. **Adds `uv.exe`** next to the server, for the Python tools, and
    **whisper.cpp** with its model and the Visual C++ runtime DLLs, for
    on-device voice input. `tools\check-dll-imports.py` fails the build if a
    DLL it needs is neither in its folder nor part of Windows.
11. **Compiles the launcher** (`launcher\RooLauncher.cs`) into `Roo.exe`. The
    build first checks that the ACP adapters it warms match
    `apps/server/src/lib/agents/host-acp/config.ts`.
12. **Builds the installer** from `roo.iss` with Inno Setup.

### Branding and telemetry

Roo's Chromium series does the branding at build time: product names, the
Windows install constants (registry root `HKCU\Software\Roo`, AppUserModelID
`Roo-Browser`, ProgIDs `RooBrHTML` / `RooBrPDF`, URL scheme `roo-browser`),
strings, icons and error pages. The usage-metrics service, crash upload and
BrowserOS update feeds are not compiled in. See
`docs/project/CHROMIUM_REBUILD.md`.

The launcher still starts the browser with `--disable-updates`, and Roo's own
updater replaces it. `tools\rebrand-windows.py` keeps its `patch` and `verify`
modes, the byte-level rebrand of the old prebuilt upstream browser, but
releases no longer use them.

What `verify-roo` allows, and why:
- `browseros`, `BROWSEROS_DIR` and `.browseros`: read once to move settings
  and data from older installs.
- C++ identifiers that kept their upstream names. They appear only as type
  and function names.

Outside the browser, `roo-server.exe` contains "posthog.com" in a
site-recognition table (data about websites, not an endpoint).

The browser's About page and `chrome://version` say Roo, and window titles end
in "- Roo".

## Install

Run `Roo-<version>-x64-setup.exe`. It installs for the current user by
default and needs no administrator rights. The standard setup mode dialog
(also the default: **Install for me only**) offers **Install for all
users**, which asks for administrator approval (UAC) and installs for every
Windows account. It asks on every run you start yourself; in-app updates
never ask and keep the kind of install you have.
- Per-user installs to `%LOCALAPPDATA%\Programs\Roo` and registers the
  browser under `HKCU`. All-users installs to `C:\Program Files\Roo` and
  registers it under `HKLM`.
- If you already have a per-user Roo and choose **Install for all users**,
  Setup removes the per-user copy after the new install has finished. If it
  can't (for example, because another Windows account is signed in), it says
  so. Setup never removes `%LOCALAPPDATA%\Roo`.
- Adds a Start menu shortcut. A desktop shortcut is offered but unchecked.
- Registers an uninstaller ("Roo", publisher "Roo") under Apps.
- Silent install: `Roo-<version>-x64-setup.exe /VERYSILENT
  /SUPPRESSMSGBOXES` (per-user). Add `/ALLUSERS` for all users or `/CURRENTUSER` to force per-user.
- Uses the same installer id as earlier Roo builds, so it upgrades them in
  place. It removes their old launcher files.

The installer and the programs are not code-signed. The first time, Windows
SmartScreen shows "Windows protected your PC". Choose **More info**, then
**Run anyway**. Browsers may also flag the download as uncommon.

### 1Password

The 1Password desktop app on Windows only connects to a browser that is
code-signed or installed system-wide under `C:\Program Files`. We have not
confirmed yet that it works with Roo. To try it:
1. Run the installer and choose **Install for all users** (accept the UAC
   prompt).
2. In 1Password, open **Settings → Browser**, click **Add Browser**, and
   pick Roo.

Roo's data stays in `%LOCALAPPDATA%\Roo` for your Windows account in both
install modes, so settings and chats carry over.

Updates install themselves. The in-app updater does the following:
1. downloads `Roo-<version>-x64-setup.exe` from the GitHub release and checks
   its SHA-256;
2. closes Roo;
3. runs the setup program silently over the same folder: `/CURRENTUSER`
   (no UAC) for a per-user install, or `/ALLUSERS` elevated (UAC) when Roo
   is installed for all users. If the UAC prompt is declined, Roo
   reopens and the Updates page says the update failed and asks for the new
   installer to be downloaded;
4. checks the new version;
5. starts Roo again.

### When an update is cut off

Setup keeps one complete version of Roo on the disk at every moment, and a mark
says which one (`installer\versions.iss`). It renames the installed folders to
`roo-previous-N`, copies the new version, checks every file, and only then
deletes the mark `roo-previous-N.complete`. That one step switches to the new
version. Nothing is deleted before it.

Both versions are on the disk for a while, so an update needs free space for the
new one (about 700 MB) and a reserve of 100 MB. Setup checks this before it closes
Roo, and the updater in the app checks it before it downloads.

| Cut off | On the disk | Complete version | Starting Roo | Running Setup again |
| --- | --- | --- | --- | --- |
| while Setup prepares | `roo-previous-N` with copies, no mark | the old one, in its place | starts it | deletes the copies, updates |
| while the old folders are renamed | mark; some folders in `roo-previous-N`, the others in their place | the old one | renames them back, starts it | the same, then updates |
| while the new version is copied or checked | mark; all old folders in `roo-previous-N`, an unfinished version in their place | the old one | moves the unfinished one to `roo-old-N`, renames the old one back, starts it | the same, then updates |
| while the old version is put back | as before, with some folders back already | the old one | continues | continues, then updates |
| after the mark is gone | the new version in its place, `roo-previous-N` | the new one | starts it | updates; deletes `roo-previous-N` |
| while `roo-previous-N` is deleted | the new version in its place, part of `roo-old-N` | the new one | starts it | updates; deletes `roo-old-N` |

Without the mark `roo-previous-N` is never used again, whole or not. If another
program still has a file in it open, it stays until the next Setup. Roo.exe only
renames; Setup and the uninstaller delete. In an all-users install Roo.exe may
not change the folder, so it asks to run the installer again.

Setup replaces and deletes only files that Roo's Setup installed. It reads their
names from its uninstall log (`unins000.dat`), which every version of Roo has; the
log of another program in the same folder does not count. If the log is missing or
damaged, only files that the new version has too count as Roo's. Everything else
in the `browser`, `server` and `extension` folders goes back to its place after
the update. If a file of the user has the name of a new file of Roo, it gets
`(kept)` added to its name.

## Where Roo keeps its data

Everything Roo writes lives in `%LOCALAPPDATA%\Roo`:

| Path | Contents |
| --- | --- |
| `profile\` | the browser profile (logins, cookies, history, extension storage) |
| `data\` | the agent server's database and files (`ROO_DIR`) |
| `logs\launcher.log`, `logs\server.log` | launcher and server logs; from 10 MB on, Roo starts a new one and keeps the last as `.old.log` |
| `server.config.json` | written by the launcher on every start |
| `old-logs-cleared` | logs of 0.0.200 and earlier still to be cleared, or "all cleared" |
| `updates\` | downloaded updates and the last install result |

Uninstalling removes the program folder and shortcuts. The data folder stays.

If the browser is started by itself, without the launcher, it uses
`%LOCALAPPDATA%\Roo\User Data`. This is never Roo's real profile, which the
launcher always passes explicitly.

## The launcher

`Roo.exe` is the Windows counterpart of the macOS `launch.sh`. It is a
windowless program, so no console window ever flashes. It:
- keeps one Roo per profile. Starting Roo again hands the request to the open
  browser.
- picks free ports, starting at 9216 for the server and 9311 for the browser's
  debugging port.
- starts the browser with Roo's extension and waits for its debugging port.
- writes `server.config.json`.
- starts the server hidden, and restarts it if it dies (at most 5 times in 10
  minutes). If the browser hangs, the server ends too; that does not count, and
  it is started again once the browser answers.
- stops the server when the browser closes.
- opens the setup page on first run.
- gives the Start menu and desktop shortcuts the browser windows' taskbar id
  (`System.AppUserModel.ID`), so Roo has one taskbar button. That id depends
  on the Windows account (not for an install in Program Files), so it is set
  at the first launch, not by the installer.
- makes a taskbar pin that starts the bare `browser\RooNav.exe` start `Roo.exe`.

Overrides, for testing:
- `ROO_DATA_ROOT`: the data folder.
- `ROO_PROFILE_DIR`
- `ROO_SERVER_PORT` and `ROO_CDP_PORT`
- `ROO_EXTRA_BROWSER_ARGS`: extra browser flags.
- `ROO_NO_DIALOG=1`: log errors instead of showing a dialog.

## Saved passwords and cookies

On Windows the browser encrypts saved passwords and cookies with a key that is
stored in the profile's `Local State`, itself protected with DPAPI for the
Windows user account. Nothing about that key depends on the program's name,
executable name or registry root. So, unlike macOS (whose keychain entry is
named after the product), the full rename needs no migration:
- an existing profile opens with its logins intact;
- there is no counterpart of `rebrand-migrate.sh`.

## Upgrading from Roo 0.0.168 and 0.0.169

Those builds used the same installer id, install folder
(`%LOCALAPPDATA%\Programs\Roo`), data folder (`%LOCALAPPDATA%\Roo`: `profile`,
`data`, `logs`) and ports (9216, 9311). The installer upgrades them in place,
and the browser profile and the server's data (providers, agents,
conversations, memory) are kept as they are.

One thing changed: Roo's extension. It used to be installed under the id
`ljjkjdepjbhlhpenddldhcilghgpbjhl` and is now loaded with the fixed id
`iabchgbhjfnkjmbmhcncfjmjbdiomica`, the same as on macOS. The browser then
uninstalls the old copy and deletes its storage. So that nothing is lost, the
launcher, before the first start of the new browser:
- copies the old extension's `Local Extension Settings` and
  `Sync Extension Settings` to the new id, but only if the new id has none yet;
- keeps a backup of the originals in
  `%LOCALAPPDATA%\Roo\backup\extension-ljjkjdepjbhlhpenddldhcilghgpbjhl`;
- writes what it copied to `logs\launcher.log`.

The old extension's IndexedDB holds a cache of server responses. The cache
refills itself. For upgrades from later Roo versions that already use
`iabchgbhjfnkjmbmhcncfjmjbdiomica`, Chromium migrates the install metadata to
the built-in component and keeps the storage under that ID.

## Updating the browser

Rebuild Chromium with the patch series as described in
`docs/project/CHROMIUM_REBUILD.md`, then pass the new `chrome.7z` with
`-BrowserArchive`. Nothing in this folder pins the browser build.
