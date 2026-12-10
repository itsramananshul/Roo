# Rebuilding the browser

Roo does not build Chromium today. `packaging/macos/build-macos.sh` repackages
the official BrowserOS neo 0.52.1.1 arm64 build and rebrands it in place
(`packaging/macos/tools/rebrand-browser.py`). The patch series under
`packages/browser/chromium_patches` is what that binary was built from. It
has not been changed for Roo, because nothing here can apply it to Chromium
(`packages/browser/CHROMIUM_VERSION`) or compile the result.

This page lists what a Roo rebuild has to change and why it was not done in
the TypeScript rename. Do the rebuild on the Windows build machine, not on the
16 GB Mac.

## Product

bos_build now builds a single product, `browseros`
(`bos_build/products/browseros/product.py`). The BrowserClaw ("BrowserOS
neo") product was removed from bos_build. The prebuilt neo binary Roo ships
*is* that product, so a rebuild produces the `browseros` product instead. The
C++ patches still carry the BrowserClaw branches
(`BUILDFLAG(BROWSEROS_PRODUCT_BROWSERCLAW)`, `browseros::Product::kBrowserClaw`,
`kBrowserClawExtensionId`, the claw server config and appcasts). Remove them
in the same rebuild, or leave them dormant.

## Telemetry to remove before shipping a rebuild

### PostHog usage metrics

`chrome/browser/browseros/metrics/browseros_metrics_service.cc` posts events
to `https://us.i.posthog.com/i/v0/e/` with BrowserOS's project keys. Removing
it touches the whole series:

| Patch file | What to remove |
| --- | --- |
| `chrome/browser/browseros/metrics/` (`BUILD.gn`, `browseros_metrics*.{h,cc}`, `browseros_metrics_extra_parts.{h,cc}`, `browseros_metrics_service.{h,cc}`) | Delete the files. Keep `browseros_installation_id.{h,cc}` only if something still needs a stable install id; nothing outside `metrics/` uses it today. |
| `chrome/browser/BUILD.gn`, `chrome/browser/browseros/BUILD.gn`, `chrome/browser/extensions/BUILD.gn`, `chrome/browser/ui/views/side_panel/BUILD.gn`, `chrome/browser/ui/webui/settings/BUILD.gn` | The `//chrome/browser/browseros/metrics` deps and the settings handler sources. |
| `chrome/browser/chrome_browser_main.cc` | The `browseros_metrics::AddBrowserOSMetricsExtraParts` registration. |
| `chrome/browser/metrics/chrome_metrics_service_client.cc` | The `BrowserOSMetrics::Log("alive", …)` ping. |
| `chrome/browser/extensions/api/browser_os/browser_os_api.cc` | The `BrowserOSMetrics::Log` calls behind the extension's metrics function. Keep the API function as a no-op, so the extension API surface does not change. |
| `chrome/browser/browseros/server/browseros_server_manager.cc`, `browseros_server_updater.cc`, `chrome/browser/browseros/extensions/browseros_extension_maintainer.cc`, `chrome/browser/ui/views/side_panel/third_party_llm/third_party_llm_panel_coordinator.cc` | The `#include` and every `BrowserOSMetrics::Log` call. |
| `chrome/browser/ui/webui/settings/browseros_metrics_handler.{h,cc}`, `settings_ui.cc` | Delete the handler and its `AddMessageHandler` registration, plus the settings toggle that used it. |
| `chromium_patches/.features.yaml` | The `metrics` feature entry. |

### Sentry crash upload

| Patch file | What it does |
| --- | --- |
| `chrome/browser/browseros/core/browseros_constants.h` | `kSentryMinidumpUrl`, BrowserOS's Sentry minidump endpoint and key. |
| `chrome/app/chrome_crash_reporter_client.cc` | Turns crash reporting on and returns `browseros::kSentryMinidumpUrl` from `GetUploadUrl()`. |
| `chrome/app/chrome_crash_reporter_client_win.cc` | The same URL for Windows. |

Drop the hunks that enable reporting and override the upload URL, so stock
Chromium behaviour (no upload) applies. Then remove the constant.

### Until a rebuild ships

The repackaged browser still contains this code, but it cannot reach either
service:

- `rebrand-browser.py` rewrites the PostHog, Sentry and `cdn.browseros.com`
  endpoints inside the binary to `*.invalid`.
- The launchers no longer pass `--host-resolver-rules`: Chromium shows an
  "unsupported command-line flag" warning bar for it, and the rewritten
  binary has no such endpoint left to block.

## BrowserOS-hosted URLs compiled into the browser

All of these point at `cdn.browseros.com`. A rebuild should point them at
Roo-owned feeds, or turn the updater off.

| Patch file | URLs |
| --- | --- |
| `chrome/browser/browseros/core/browseros_constants.h` | `extensions/extensions.json`, `extensions/extensions.alpha.json`, `extensions/update-manifest.xml`, `extensions/update-manifest.alpha.xml` |
| `chrome/browser/browseros/server/browseros_server_config.cc` | `appcast-server.xml`, `appcast-server.alpha.xml`, `appcast-claw-server.xml`, `appcast-claw-server.alpha.xml` |
| `chrome/browser/mac/sparkle_glue.mm` | `appcast`, `appcast-claw` (browser updates) |
| `chrome/browser/win/winsparkle_glue.cc` | `appcast-win.xml`, `appcast-win-arm64.xml`, `appcast-claw-win.xml`, `appcast-claw-win-arm64.xml` |

bos_build itself downloads server and onboarding resources from BrowserOS's R2
bucket (`bos_build/config/download_resources.yaml`). Its release workflows are
not in this repository. A Roo rebuild should stage resources from this
checkout instead: `--resource-mode source`, see `bos_build/README.md`.

## Binary interface that still says "browseros"

TypeScript reads every one of these names from
`packages/roo-agent/packages/shared/src/constants/browser-interface.ts`. The
Go dev CLI mirrors them in `tools/dev/browser/args.go` and
`tools/dev/proc/state.go`. Rename them in the patches first, then update those
modules in the same change:

| Interface | Current name | Where it is defined |
| --- | --- | --- |
| Switches | `--browseros-cdp-port`, `--browseros-server-port`, `--browseros-mcp-port`, `--browseros-proxy-port`, `--browseros-extension-port`, `--browseros-extensions-url`, `--browseros-product`, `--browseros-dock-icon`, `--disable-browseros-server`, `--disable-browseros-server-updater`, `--disable-browseros-extensions` | `chrome/browser/browseros/core/browseros_switches.h` |
| Product id | `browseros` (value of `--browseros-product`) | `browseros_product_state.cc` |
| Extension API | `chrome.browserOS`, plus `chrome.sidePanel.browserosToggle` / `browserosIsOpen` | `chrome/common/extensions/api/browser_os.idl` and the side panel API patches |
| Prefs | `browseros.server.*`, `browseros.show_llm_chat`, `browseros.vertical_tabs_enabled`, `browseros.onboarding_completed`, and the rest of `BROWSER_PREFS` | `chrome/browser/browseros/core/browseros_prefs.*` |
| Sidecar key | `instance.browseros_version` | `browseros_server_config.cc` |
| Bundled extensions dir | `browseros_extensions` | `chrome/browser/browseros/bundled_extensions` |
| Product state dir | `BROWSEROS_DIR`, default `~/.browseros` | `browseros_product_state.cc` (`kBrowserOSDirectoryEnvironment`) |
| Server binary | `resources/bin/browseros_server`, state under `.browseros/current_version` | `browseros_server_config.cc` |
| WebUI hosts | `chrome://browseros/*` (virtual URLs for the agent extension pages), `chrome://browseros-onboarding` | `chrome/browser/chrome_content_browser_client.cc`, `chrome/browser/ui/omnibox/chrome_omnibox_client.cc`, `chrome/common/webui_url_constants.{h,cc}` |
| Extension ids | `kAgentExtensionId` `bflpfmnmnokmjhmgnolecpppdbdophmk` (the `browseros` product) and `kBrowserClawExtensionId` `pjimfkbpehlcllblajnpfamdfjhhlgkc` (the neo build Roo ships; `build-macos.sh` rewrites it in the binary to Roo's `ljjkjdepjbhlhpenddldhcilghgpbjhl`) | `browseros_constants.h` |

Follow-ups that go with the renames:

- **Prefs live in users' profiles.** Register the new names and migrate the old
  `browseros.*` values once at startup, the same way the server moves
  `~/.browseros` (`packages/roo-agent/packages/shared/src/data-dir.ts`). Without
  that, the onboarding flag and the port and panel settings reset.
- **Product state directory.** Read the old `BROWSEROS_DIR` and `~/.browseros`
  as a fallback for one release.
- **Server binary.** The server build already names it `roo-server`.
  `bos_build/config/copy_resources.yaml` renames it to `bin/browseros_server`
  while the patch expects that name. Once `browseros_server_config.cc` uses
  `roo-server`, drop the rename and set `runtime_binary_name` and
  `macos_binaries` in `bos_build/products/browseros/product.py`.
- **Extension id.** Make Roo's id the agent extension id in the patches, so
  `build-macos.sh` no longer has to rewrite it in the binary.
- **Packaging.** Update the switches and the `{"browseros":{"onboarding_completed":true}}`
  first-run prefs in `packaging/macos/build-macos.sh`, and the string table in
  `rebrand-browser.py`. Strings the binary no longer contains need no rewrite.

C++ identifiers (`BrowserOSServerManager`, `browseros::` namespaces and so on)
are not user-visible and can keep their names.
