# Roo for Windows

`build-windows.ps1` builds Roo for Windows x64 and its per-user installer,
`dist\Roo-<version>-x64-setup.exe`. It takes the prebuilt upstream browser
0.52.1.1 for Windows x64 (Chromium 155.0.8318.26), the same build the macOS
package uses, and repackages it, the way `packaging/macos/build-macos.sh` does
on a Mac. Nothing is compiled from Chromium source, and the upstream installer
is never run: its payload is only unpacked.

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

The first run downloads, and checks against pinned SHA-256 hashes:
- the upstream installer (135 MB, from the project's GitHub release);
- 7-Zip 26.06 (`7zr.exe`, then `7z.exe` from the official x64 package);
- rcedit 2.0.0;
- uv 0.13.10;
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
.\build-windows.ps1              # stage and build dist\Roo-<version>-x64-setup.exe
.\build-windows.ps1 -StageOnly   # stage only, into build\stage\Roo
```

The server artifact is pinned by hash (`$ServerZipSha256`). After a rebuild,
the script stops and prints the new hash. Check it is a fresh build of this
checkout, then paste it in. The script also refuses an artifact or an
extension whose version is not `ROO_VERSION`.

Or let the script build both from this checkout (after `bun install` in
`packages/roo-agent`):

```powershell
.\build-windows.ps1 -BuildServer -BuildExtension
```

A server built this way is checked by version, not by the pin.

Options:

| Option | Default | Use |
| --- | --- | --- |
| `-BuildServer` | off | Build the windows-x64 server first and use it. |
| `-ServerZip <path>` | `assets\roo-server-resources-windows-x64.zip` | A server artifact built elsewhere (see the pin rules below). |
| `-BuildExtension` | off | Run `bun run build` in `apps\app` first. |
| `-ExtensionBuild <path>` | `$env:ROO_EXTENSION_BUILD`, else `apps\app\dist\chrome-mv3` | A built extension folder. |
| `-WorkDir <path>` | `$env:ROO_WIN_WORK_DIR`, else `build` | Extraction and staging. |
| `-CacheDir <path>` | `$env:ROO_WIN_CACHE_DIR`, else `<WorkDir>\cache` | Pinned downloads. |
| `-OutDir <path>` | `$env:ROO_WIN_OUT_DIR`, else `dist` | The installer. |
| `-ReleaseTag <tag>` | `$env:GITHUB_REF_NAME` on a tag build | Fails unless it is `v<ROO_VERSION>`. |
| `-UpstreamInstaller <path>` | download | A local copy of the upstream installer (still hash-checked). |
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
    packaging/windows/build-windows.ps1 -BuildServer -BuildExtension
    -ReleaseTag '${{ github.event.release.tag_name }}'
- run: gh release upload '${{ github.event.release.tag_name }}' '${{ steps.build.outputs.setup }}'
  env: { GH_TOKEN: '${{ github.token }}' }
```

This is only an outline; the real workflow file is not in this branch.

- The runner already has Python, Node, curl and the .NET Framework compiler.
  If Inno Setup 6 is not installed, the script sets up the pinned portable copy
  itself.
- With `-ReleaseTag` (or on a tag push, from `GITHUB_REF_NAME`), the build fails
  unless the tag is `v<ROO_VERSION>`. The server artifact must report that same
  version, and the extension too.
- The step outputs `setup` (the installer's full path) and `sha256`, written to
  `GITHUB_OUTPUT`.
- Caching `packaging/windows/build/cache` (or `-CacheDir`) saves the 135 MB
  upstream download; everything in it is hash-checked on each run.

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

1. **Downloads.** Fetches and hash-checks the upstream installer, 7-Zip,
   rcedit, uv and, when none is installed, Inno Setup. With `-BuildServer` or
   `-BuildExtension`, it first builds those from this checkout.
2. **Extracts.** Unpacks the browser (`Chrome-bin`) from the installer with
   7-Zip into `build\stage\Roo\browser`.
3. **Patches the extension catalog id.** In `chrome.dll`, the upstream bundled
   extension's id becomes `gjohmeciopdblcfajhhmcimkbclfaefi`, an id nothing
   installs. It is counted before and after: exactly one occurrence.
   - It must not be Roo's own id. The browser blocks its bundled id when that
     id arrives through `--load-extension`.
   - It differs from the id the macOS build uses
     (`ljjkjdepjbhlhpenddldhcilghgpbjhl`). Roo 0.0.168 and 0.0.169 for Windows
     installed Roo's extension under that id, so their profiles still list it.
     Reusing it would keep that old copy loaded next to the new one.
4. **Empties the bundled extensions.** Deletes the bundled `.crx` files and
   writes `{}` to `bundled_extensions.json`. Roo's extension is loaded unpacked
   instead.
5. **Installs the paks.** Checks all 223 upstream paks against
   `assets\paks\upstream-paks.json`, then installs the four prebuilt Roo paks
   (`assets\paks`), checking hashes before and after:
   - the About page;
   - the theme logo (the Roo panda, resource 14306 on Windows);
   - the English strings.
6. **Rebrands the browser** with `tools\rebrand-windows.py patch`; see
   "Rebranding" below.
7. **Stamps the version resources.** rcedit sets Company, Product and
   Description to "Roo" on every browser exe and dll, and the Roo icon on the
   exes.
   - File and product versions stay as they are: the browser finds its
     version folder from its own version resource.
   - Third-party libraries (Direct3D, Vulkan, SwiftShader, WinSparkle) keep
     their makers' names.
8. **Verifies the rebrand** with `tools\rebrand-windows.py verify`. The build
   fails on any name, string or visible pak text in the forbidden list.
9. **Adds Roo's extension** in `extension\`, with the fixed manifest key that
   gives the id `iabchgbhjfnkjmbmhcncfjmjbdiomica`.
10. **Adds the agent server** in `server\resources\bin\roo-server.exe`, with
    its version resource set to the release version.
11. **Adds `uv.exe`** next to the server, for the Python tools.
12. **Compiles the launcher** (`launcher\RooLauncher.cs`) into `Roo.exe`. The
    build first checks that the ACP adapters it warms match
    `apps/server/src/lib/agents/host-acp/config.ts`.
13. **Builds the installer** from `roo.iss` with Inno Setup.

### Rebranding

Windows must show only Roo. `tools\rebrand-windows.py` makes the following
changes.

**Renames.**
- `chrome.exe` becomes `RooNav.exe`, so Task Manager and the file properties
  say Roo.
- The upstream agent server and the Start-tile images are removed.

**Binary strings.** Patches every exe and dll with same-length replacements,
in ASCII and UTF-16:
- the product names;
- the install constants in `chrome_elf.dll`:
  - registry root `HKCU\Software\Roo\browser`;
  - taskbar AppUserModelID `Roo-Browser.<user>`;
  - ProgIDs `RooBrHTML` and `RooBrPDF`;
  - URL scheme `roo-browser`;
- the notification name, error messages, the flags page and toolbar strings.

**Telemetry and updates.** The product-analytics endpoint and key, the crash
upload URL and the update server all point at `*.invalid`, so nothing can
reach them. That includes the feed of the browser's built-in updater
library. The launcher also maps those hosts to nowhere
(`--host-resolver-rules`) and starts the browser with `--disable-updates`.
The upstream installer never runs, so its updater service and scheduled
tasks are never registered.

**Paks.** Rewrites the product strings in every pak, including the welcome
(onboarding) page and the Lighthouse error-reporting key.

Internal identifiers stay as they are:
- the extension API namespace;
- preference keys;
- command-line switches;
- environment variable names;
- internal page hosts such as the onboarding page's `chrome://` URL.

Renaming them would break the profile or the agent, and the user never sees
them.

What remains, and why:
- `Roo.exe` contains the three blocked host names, as its own block list.
- `roo-server.exe` contains "posthog.com" in a site-recognition table (data
  about websites, not an endpoint). It also contains one sentence in the
  agent's system prompt that names the upstream product, telling the model not
  to use that product's tools.
- One database migration mentions the upstream name in SQL comments.

The browser's About page and `chrome://version` say Roo, and the welcome page
says "Hi, I'm Roo." Window titles end in "- Roo".

## Install

Run `Roo-<version>-x64-setup.exe`. It needs no administrator rights.
- Installs to `%LOCALAPPDATA%\Programs\Roo`.
- Adds a Start menu shortcut. A desktop shortcut is offered but unchecked.
- Registers an uninstaller ("Roo", publisher "Roo") under Apps.
- Silent install: `Roo-<version>-x64-setup.exe /VERYSILENT`.
- Uses the same installer id as earlier Roo builds, so it upgrades them in
  place. It removes their old launcher files.

The installer and the programs are not code-signed. The first time, Windows
SmartScreen shows "Windows protected your PC". Choose **More info**, then
**Run anyway**. Browsers may also flag the download as uncommon.

Updates install themselves. The in-app updater does the following:
1. downloads `Roo-<version>-x64-setup.exe` from the GitHub release and checks
   its SHA-256;
2. closes Roo;
3. runs the setup program silently over the same folder;
4. checks the new version;
5. starts Roo again.

## Where Roo keeps its data

Everything Roo writes lives in `%LOCALAPPDATA%\Roo`:

| Path | Contents |
| --- | --- |
| `profile\` | the browser profile (logins, cookies, history, extension storage) |
| `data\` | the agent server's database and files (`ROO_DIR`) |
| `logs\launcher.log`, `logs\server.log` | launcher and server logs |
| `server.config.json` | written by the launcher on every start |
| `updates\` | downloaded updates and the last install result |

Uninstalling removes the program folder and shortcuts. The data folder stays.

If the browser is started by itself, without the launcher, it uses
`%LOCALAPPDATA%\Roo\browser\User Data`.
- This is never Roo's real profile, which the launcher always passes
  explicitly.
- The folder name is set by a fixed-length string inside the browser binary,
  so it cannot be `browser-default` like on macOS.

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
  minutes).
- stops the server when the browser closes.
- opens the setup page on first run.
- gives the Start menu and desktop shortcuts the browser windows' taskbar id
  (`System.AppUserModel.ID`), so Roo has one taskbar button. That id depends
  on the Windows account, so it is set at the first launch, not by the
  installer.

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

The extension's IndexedDB holds only a cache of server responses, so it is not
copied; the cache refills itself.

## Updating the upstream browser build

1. Update the pins (installer URL and hash) in `build-windows.ps1`.
2. Run `.\build-windows.ps1 -StageOnly` once. It extracts the new build into
   `build\mini\Chrome-bin`, then stops at the first pinned file that differs.
3. Rebuild the paks:

   ```powershell
   python -I tools\make-windows-paks.py --source-dir build\mini\Chrome-bin\<chromium version> --out assets\paks
   ```

4. Paste the printed hashes into `build-windows.ps1`, and regenerate
   `assets\paks\upstream-paks.json`.
5. Check that `tools\rebrand-windows.py verify` still passes. A new build may
   carry new strings.
