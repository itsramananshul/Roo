# Roo visual parity captures

Use the same `roo-new-look` revision and staged browser and extension on both
machines. Use Node.js 22 or later. Pass the staged application as the single
argument.

macOS:

```sh
node tools/visual-parity/capture.mjs '/path/to/stage/Roo.app'
```

Windows PowerShell:

```powershell
node .\tools\visual-parity\capture.mjs 'D:\path\to\stage\Roo.exe'
```

On Windows, the staged directory must contain `browser\RooNav.exe` and
`server\resources\bin\roo-server.exe` beside the launcher. The script starts
the inner browser and server directly so that the desktop launcher never runs.
On macOS it accepts either the equivalent staged launcher bundle or a native
QA bundle with `Contents/Resources/RooServer/default/resources` and the staged
Roo extension.

The script makes a disposable browser and server profile for each theme (light and dark) in the Classic look. It seeds the same pinned favicons, tab groups,
article, profile names and mock model in each. Fixture pages and responses are
served on loopback. No provider accounts or credentials are needed.
`ROO_PARITY_OUTPUT` overrides the default output directory, which is
`~/src/roo-design-mockups/parity/mac` or `parity\win` in the Windows checkout.

Full windows are captured at 1440×900 with Chromium device scale set to 1.
Popups and browser controls are captured at their natural logical size.
Paired files have the same names, including per-page Chromium Settings and Roo
Settings captures. `capture-results.json` records each capture, unavailable
surfaces, and visible control dimensions and computed styles. Check unavailable
entries and missing pairs before comparing images. A capture failure produces a
nonzero exit code and preserves the other results. Caption buttons remain in
their platform positions and native fonts and font rasterization can differ.

To generate the side-by-side review when both sets are available, set
`ROO_PARITY_REFERENCE` to the other machine's copied output directory before
capturing. Open `comparison.html` from the new output directory. Each column
links to the original PNG at its captured resolution.

## Test and QA browser launches

Every automated, test and QA browser launch must be quiet and must never prompt
the desktop for permissions:

- Pass `--disable-notifications`, `--deny-permission-prompts`, `--no-first-run`
  and `--no-default-browser-check` on the browser command line.
- Seed `profile.default_content_setting_values.notifications = 2` in the
  disposable profile's `Default/Preferences` file before the browser starts.
- Never request notification authorization through `UNUserNotificationCenter`
  or `requestAuthorization` under a test or QA flag.
- Never use `open`, LaunchServices, `NSWorkspace` or another shell hand-off to
  start a QA bundle. Execute the staged binary directly, as `capture.mjs` does
  for both the browser and the local server.

`capture.mjs` follows this policy for every capture run. Packaging launcher
tests keep their notification-blocking flags and preference seeding inside the
headless/test path (`ROO_LAUNCHER_HEADLESS=1`, `ROO_EXTRA_BROWSER_ARGS`, or a
test-only profile), so ordinary production launches keep notifications
enabled.
