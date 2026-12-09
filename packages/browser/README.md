# Roo browser (Chromium fork)

The Chromium patch series and build system behind the browser Roo runs in.
Both are inherited from BrowserOS, and the product they build is still called
`browseros`.

> Roo ships a prebuilt browser today; nothing here is built for a Roo release
> yet. `docs/project/CHROMIUM_REBUILD.md` covers what a rebuild has to change,
> including the telemetry and the BrowserOS-hosted URLs compiled into the
> patches.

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

```bash
cd packages/browser
uv sync
uv run browseros --help
uv run browseros build --preset debug
```

`bos_build/README.md` explains presets, resources, signing and packaging.
A Chromium build needs about 100 GB of disk and the platform toolchain
(Xcode on macOS, Visual Studio 2022 and the Windows SDK on Windows, Chromium's
Linux build deps on Linux).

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
