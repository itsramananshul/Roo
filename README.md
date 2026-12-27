# Roo

**A Chromium browser with an AI agent built in.** Roo works on macOS and Windows with your
tabs, extensions and signed-in sites. Ask a question about the page or give the agent a
multi-step task, then follow its work in the side panel.

**[Download Roo](https://github.com/itsramananshul/Roo/releases/latest)** ·
**[Documentation](docs/index.mdx)** · **[Changelog](docs/changelog.mdx)**

![Roo’s side panel shows Claude Code checking hotel availability and listing the steps it has completed](docs/images/roo/showcase/01-agent-at-work.png)

## Install Roo

| Platform | Download | Install |
| --- | --- | --- |
| macOS 13 or later on Apple Silicon | `Roo-<version>-arm64.dmg` | Open the DMG and drag Roo into Applications. Roo is signed but not notarized, so if macOS blocks the first launch, right-click Roo and choose **Open** (on macOS 15 or later, go to **System Settings → Privacy & Security → Open Anyway**). |
| Windows 10 or 11 (64-bit) | `Roo-<version>-x64-setup.exe` | Run the installer. Setup asks whether to install for you only (needs no administrator rights) or for all users (needs an administrator; updates also ask for administrator approval). The installer is unsigned, so if SmartScreen says “Windows protected your PC,” choose **More info**, then **Run anyway**. |

Releases ship for macOS and Windows. For first-launch prompts and platform details, see
[Installation](docs/installation.mdx).

## Start your first task

1. **Open the side panel.** Press **Option+A** on a Mac or **Alt+A** on Windows, or click
   the Roo toolbar button.
2. **Choose an agent or model.** Open **Settings → Models & agents** to add a provider, sign in
   with a supported subscription or use **Scan & refresh** to find an installed coding agent.
   Select it in the picker at the top of the panel.
3. **Choose an access mode.** The pill under the composer defaults to **Full access**.
   You can switch the conversation to **Auto** or **Manual**. See [Access modes](docs/access-modes.mdx).
4. **Give it a task.** Try *“Pull this table into a spreadsheet.”* Roo already has the
   active tab’s visible text, headings and metadata. Add other tabs with `@`.

See [Quick start](docs/quickstart.mdx) for more examples and how to steer a running task.

## Feature tour

### Work in your signed-in tabs

Roo has 57 browser tools for tasks such as navigating, filling forms, using file pickers,
downloading files and checking results. The agent can read scans with native OCR, fill PDF
forms and create PDF, Word, Excel, CSV and PowerPoint files. See the
[Tools reference](docs/tools.mdx) and [Documents & OCR](docs/documents.mdx).

Use the same composer for questions and tasks. Send a follow-up while the agent works, or
use `/goal` to keep it working until it completes the objective or needs your help. You can inspect
each tool call in the run timeline and branch, edit and resend, or replay from your
conversation history. See [The side panel](docs/side-panel.mdx).

### Bring your own AI

Use an API key, a local model such as Ollama or LM Studio, or sign in with ChatGPT Plus/Pro,
GitHub Copilot or Qwen Code. Roo can also run Claude Code, Codex, OpenCode and other
coding-agent CLIs you already use. **Scan & refresh** looks for 11 known CLIs, and Roo
remembers the model you pick for each CLI agent. See [Agents & models](docs/agents-and-models.mdx)
and [Model providers](docs/model-providers.mdx).

![Roo’s picker lists model providers such as OpenAI and Ollama alongside Claude Code, Codex and OpenCode](docs/images/roo/showcase/02-bring-your-own-ai.png)

### Schedule tasks and watch pages

Run a prompt daily or at an interval, with retries, failure notifications and a diff of
each completed run. A page watch checks for text changes in your browser, including on
signed-in pages. Both run while Roo is open. Save a finished run as a playbook to reuse it
by name. See [Schedules & watches](docs/schedules-and-watches.mdx) and [Playbooks](docs/playbooks.mdx).

![Scheduled tasks in Roo show run history beside a page watch with a text diff](docs/images/roo/showcase/03-schedules-and-watches.png)

### Import from another browser

Bring over bookmarks, recent history and saved passwords through **Settings → Import**. Roo supports Chrome, Edge, Brave, Comet and Opera on macOS and Windows,
plus Safari on a Mac. Sign in to your sites again after importing. See
[Import from another browser](docs/browsing.mdx#bring-your-data-from-another-browser).

![Roo’s import screen shows Chrome and Brave import options and an Edge import in progress](docs/images/roo/showcase/04-import-from-another-browser.png)

### Talk to Roo

Click the microphone or hold **Right Option** on a Mac or **Right Alt** on Windows to
dictate. Roo can transcribe on your device or use a provider you configure. It can also
read answers aloud. See [Voice](docs/side-panel.mdx#voice).

![Voice input in Roo on a Mac shows the Right Option key and an active listening indicator](docs/images/roo/showcase/05-voice.png)

## Data and controls

- Roo stores conversations, memory, schedules, watches, playbooks and provider keys in a
  local SQLite database. Roo has no account or cloud sync. Incognito chats are never saved
  or learned from. Browsing memory is on by default and keeps pages for 90 days. See [Privacy & security](docs/privacy-and-security.mdx) and [Memory](docs/memory.mdx).
- Pair your phone over the local network to chat, follow tool activity, stop runs or answer
  the agent’s questions. Phone access is off by default. See [Phone control](docs/phone-control.mdx).
- Roo checks GitHub Releases for updates and verifies the installer’s SHA-256 checksum.
  On macOS it also verifies the code signature and rolls back if installation fails.
  See [Updates](docs/updates.mdx).

Roo’s data folder is `~/Library/Application Support/Roo/data` on macOS and
`%LOCALAPPDATA%\Roo\data` on Windows. It holds the database, tool output, a sandbox per
conversation and the shared working folder for CLI agents. Downloaded installers and the
last install log live in the adjacent `updates` folder. When you delete a conversation or
memory note in the app, Roo removes it from the database, together with the messages a CLI
agent's session kept of that conversation in `agents/acp-sessions`.

## Build from source

The [Contributing guide](docs/contributing.mdx) maps the Chromium build in `packages/browser`
and the agent platform in `packages/roo-agent`, a [Bun](https://bun.sh) 1.4 workspace. The
workspace’s `README.md` covers development, and its `RELEASING.md` covers releases.
Engineering notes live in `docs/project`.

## License

Roo is licensed under AGPL-3.0. See `LICENSE` at the repository root.

Built on [BrowserOS](https://github.com/browseros-ai/BrowserOS).
