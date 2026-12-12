# Roo browser (Chromium fork)

The Chromium patch series and build system behind Roo's browser. Since 0.0.182
every Roo release, on macOS and Windows, ships a browser built from this folder:
Chromium compiled from source with these patches, branded Roo, with Roo
Assistant built in as a component and without BrowserOS's usage metrics, crash
uploads or hosted services. The build system is inherited from BrowserOS, so its
CLI and product id are still called `browseros`.
`docs/project/CHROMIUM_REBUILD.md` lists what the series changes for Roo.

Pinned to the Chromium version in `CHROMIUM_VERSION` (`BASE_COMMIT` holds the
matching commit). Python 3.12+. Licensed under [AGPL-3.0](../../LICENSE).

## Layout

```
packages/browser/
├── bos_build/          # Build and release CLI (`browseros`), see bos_build/README.md
├── chromium_patches/   # Per-file patches mirroring the Chromium tree
│   └── .features.yaml  # Feature registry that groups the patches
├── chromium_files/     # New files added to Chromium (product resources)
├── series_patches/     # Ordered patch series, per platform
├── resources/          # Icons, entitlements, version file
├── tools/
│   ├── bpatch/         # Patch store CLI (Rust), see tools/bpatch/README.md
│   └── vendor_uploads/ # Uploads third-party binaries (lima, bun, agent CLIs) to R2
├── CHROMIUM_VERSION
├── BASE_COMMIT
└── pyproject.toml
```

## Building

A Chromium build needs about 100 GB of disk and the platform toolchain: Xcode
on macOS, Visual Studio 2022 with the Windows SDK on Windows. Check out
Chromium at `BASE_COMMIT` first, then apply the series and configure:

```bash
cd packages/browser
uv sync
uv run browseros build -m chromium_replace,string_replaces,series_patches,patches,resources,configure \
  -t release -a <arm64|x64> -S /path/to/chromium/src
```

Then compile and package:

- **macOS (arm64):** `autoninja -C out/Default_browseros_arm64 chrome` builds
  `Roo.app` (bundle id `com.roo.browser.navigator`). Package it with
  `ROO_BROWSER_APP=/path/to/Roo.app packaging/macos/build-macos.sh`.
- **Windows (x64):** `ninja -C out\Default_browseros_x64 chrome mini_installer`
  writes `chrome.7z`. Package it with
  `packaging\windows\build-windows.ps1 -BrowserArchive <out>\chrome.7z`.

Both packagers need the agent server staged first: see
`docs/project/CHROMIUM_REBUILD.md` for the Windows steps and
`packaging/macos/README.md` for macOS. Release flags (official build, no Google
API keys, no Sparkle or WinSparkle, no reporting) are in
`bos_build/config/gn/flags.*.release.gn`. `bos_build/README.md` explains
presets, resources and signing.

## Patches

`chromium_patches/` changes or adds files in the Chromium tree; the
`series_patches/` series apply in order on top. The registry in
`chromium_patches/.features.yaml` groups patches into features, and both
bos_build and `tools/bpatch` read it. To change a patch, edit the Chromium
checkout and extract the change with `bpatch` (see its README), then run a full
apply and build.

## Related

- [Chromium build instructions](https://chromium.googlesource.com/chromium/src/+/main/docs/linux/build_instructions.md)
- [ungoogled-chromium](https://github.com/ungoogled-software/ungoogled-chromium), the source of the privacy patches
- [Roo agent](../roo-agent/), the TypeScript and Go code that runs inside the browser
