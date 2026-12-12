# Roo

**A web browser with an AI agent built in.** Roo is a complete desktop browser for macOS and
Windows, with your tabs, sign-ins, extensions and history working the way you expect. Press
**Alt+A** and an agent opens in the side panel. It reads the page you're on, works in your
signed-in tabs, reads and writes real documents, and keeps going until the job is done.

The agent can be a model from your own provider (Anthropic, OpenAI, Google, OpenRouter,
Ollama, LM Studio and more), a ChatGPT or Copilot subscription, or a coding-agent CLI you
already use (Claude Code, Codex, OpenCode, Gemini CLI and others). Conversations, memory,
schedules, playbooks and files stay in a local database and folder on your computer.

![Roo home screen: "What should your agent work on next?" with the provider picker and a running agent](docs/images/roo/home.png)

**[Download](https://github.com/itsramananshul/Roo/releases/latest)** ·
**[Documentation](docs/index.mdx)** · **[Changelog](docs/changelog.mdx)**

## Highlights

- **One agent, no modes to juggle.** Every message is a full agent turn, and the loop runs
  until the model stops calling tools. Choose **Full access**, **Auto** or **Manual** per
  conversation from the composer.
- **Steer it mid-run.** Type while the agent works: your message is queued and folded into
  its next step, and you can edit or cancel it until the agent reads it.
- **Long tasks.** `/goal` sets a standing objective. The agent keeps working until it reports
  the goal complete or blocked.
- **It knows the page.** The visible text, headings and metadata of the active tab, and of
  every tab you `@`-mention, go with each message.
- **57 browser tools**, plus server tools for playbooks, page watches, browsing memory, a
  sandbox workspace and questions back to you. See the [tools reference](docs/tools.mdx).
- **Real documents.** Read PDF, DOCX, XLSX, PPTX, CSV and images, with native OCR for scans.
  Create PDF, Word, Excel, CSV and PowerPoint files. Fill PDF forms and parse invoices.
- **Bring your coding agent.** **Scan & refresh** finds 11 known CLIs on your PATH and adds
  them, with a per-conversation model picker, a model choice that sticks across chats, and
  pre-warmed sessions.
- **Memory that stays local.** Six kinds of note (facts, preferences, projects, people,
  instructions, site rules), learned after each turn, with a credential guard that keeps
  secrets out. Optional browsing memory lets you and the agent find pages you've seen.
- **Work that runs without you.** Scheduled tasks with retries, failure notifications and
  run-to-run diffs. Page watches that check through your own browser, so sign-ins work.
  Playbooks that turn a finished run into steps you can rerun by name.
- **Conversations you can work with.** Search across conversations and memory, branch from
  any message, edit and resend, replay a request, and inspect a timeline of every tool call.
- **Voice.** On-device dictation (macOS speech recognition, or whisper.cpp on Windows) or
  your own transcription provider, a hold-to-talk hotkey, and read-aloud.
- **Your phone as a remote.** Pair a phone over the local network with a QR code to chat,
  follow tool activity, stop runs and answer the agent's questions.
- **Verified updates.** Roo updates itself from GitHub Releases and refuses any installer
  whose SHA-256 doesn't match. On macOS it also verifies the code signature and rolls back
  automatically if an install fails.

## Feature tour

### Read anything

- **The page you're on, automatically.** Every message carries the active tab's visible
  text, headings and metadata. Type `@` to pull in any other tab in the window. Text you
  select on a page shows up as a chip you can send.
- **Files you drop in.** Attach PDFs (scanned ones are OCR'd), Word, Excel, PowerPoint,
  CSV/TSV, Markdown, text, JSON, HTML, XML, YAML and images. The limits are 25 MB per
  file, 10 files and 64 MB per message.
- **Files on disk.** `document_read` reads local documents the same way, in chunks for long
  files, and `document_parse_invoice` pulls vendor, dates, totals and line items out of an
  invoice. OCR uses the operating system's own engine (Apple Vision on macOS,
  Windows.Media.Ocr on Windows), so no model is bundled or downloaded.
- **Any web page, cleanly.** `web_read` opens a URL in a background tab of your signed-in
  browser and returns clean Markdown. It prefers site APIs and feeds (GitHub, Reddit threads,
  YouTube transcripts, RSS), rejects cookie banners, and reports login walls and CAPTCHAs
  instead of guessing.
- **Structured data.** `extract` turns tables, repeated cards or search results into JSON,
  CSV or XLSX, scrolling infinite lists first if asked.

### Hands

The agent drives the browser through an accessibility snapshot with stable element refs,
reads back a diff after every action, and can switch to numbered set-of-marks screenshots
when a target isn't in the tree. It finds elements from a plain description, and checks the
page with `verify` before it says a task is done. It manages tabs, tab groups and windows,
fills forms, drags and drops files, uses the clipboard, uploads and downloads, and runs
scripted multi-step flows. It handles what usually stops an agent: JavaScript dialogs, custom
file pickers, popups, cookie banners, HTTP sign-in prompts, site permission requests and
browser prompts such as "Add extension?". It can read a page's console and network traffic,
manage cookies, emulate devices and network conditions, and call a site's own WebMCP tools.
When it wants to show you something, it highlights it on the page and brings the tab to the
front.

When it needs you (a question, an approval before paying or sending, or a CAPTCHA only you
can solve), the agent pauses with `ask_user` and waits for your answer.

### Chat

- One composer for questions and tasks. Pick an access mode and a memory switch per
  conversation.
- **Steer** a running turn by typing: queued messages show as chips you can edit or cancel.
- **Branch** from any message, **edit and resend** into a new branch, or **replay** a
  request. The original conversation is never rewritten.
- **Run timeline**: every tool call with status, duration, arguments and screenshots.
- **Search** across all conversations, memory and pages you've visited (unless browsing
  memory is off).
- **Previews** of files the agent mentions: images and PDFs inline, the first 50 rows of a
  CSV, and open/download cards for Office files.
- **Voice**: click to dictate or hold a hotkey (Right Option/Alt by default), and have any
  answer read aloud.

### Agents and models

- **Native providers**: Anthropic, OpenAI, Google, OpenRouter, Azure, Bedrock, Ollama,
  LM Studio, Moonshot, any OpenAI-compatible endpoint, and the ChatGPT Plus/Pro, GitHub
  Copilot and Qwen Code sign-ins. **Scan & refresh** also pulls live model lists, using your
  own key, from the providers that publish one.
- **Coding-agent CLIs over ACP**: Claude Code and Codex run through pinned ACP adapters.
  OpenCode, Gemini CLI, Qwen Code, Goose, Cursor Agent, Kimi CLI, Auggie, Hermes and
  OpenClaw are added as custom agents when **Scan & refresh** finds them. Each CLI gets
  Roo's browser tools over MCP.
- **Sticky model choice**: a model you pick for a CLI agent stays for new chats, other
  tabs and restarts. Picking *Agent default* never changes the agent's own settings.
- **Roo as an MCP server**: point Claude Code, Codex, Claude Desktop or any MCP client at
  Roo and it gets the same browser tools.
- CLI sessions are pre-warmed while you type. Conversations run in parallel, each pinned
  to its own agent and model.

### Scheduling, watches and memory

- **Scheduled tasks** run daily, every N hours or every N minutes. They retry on failure,
  notify you when they give up, and show what changed since the last run.
- **Page watches** check a URL (or a CSS selector on it) from 1 minute to 1 week apart and
  notify you on change, with a coloured change history.
- **Memory** learns standing facts after each turn and recalls past conversations when a
  question looks related. Site rules apply only on their site. The credential guard
  refuses passwords, API keys, tokens, one-time codes, card numbers and private keys.
- **Browsing memory** (on unless you turn it off) remembers the text of pages you visit for 90 days,
  skipping incognito windows and pages with password or payment fields.
- **Playbooks** turn a finished run into numbered steps you can run by name ("Run playbook
  weekly report"). Site playbooks are shown to the agent whenever you're on that site.

### Privacy and security

- Conversations, memory, playbooks, schedules, watches and provider keys live in a local
  SQLite database. There is no Roo account and no cloud sync.
- Chats in an incognito window are never stored or learned from.
- Page text and tool output reach the model inside untrusted-data blocks. Memory goes in its
  own block, with prompt tags stripped.
- Phone access is off by default. Pairing codes are six digits, single-use, expire after
  five minutes and die after ten wrong tries. Only SHA-256 hashes of device tokens are
  stored, and the phone can reach only an allowlist of routes.
- Each conversation gets its own sandbox folder for scratch files. In Full access the
  sandbox shell runs with your permissions, so the sandbox is a tidy workspace there,
  not a security boundary.

See [docs/privacy-and-security.mdx](docs/privacy-and-security.mdx) for exactly what each
access mode allows and which network calls Roo makes.

### Updates

Roo checks [GitHub Releases](https://github.com/itsramananshul/Roo/releases) shortly after
start and every six hours, and shows an **Update** pill when a new version is out.
**Settings → Updates** shows the release notes. It downloads the installer for your
platform and refuses it unless its SHA-256 matches the checksum GitHub publishes. On macOS
the install helper also checks the new app's bundle id and code signature, keeps the old
app as `Roo.app.previous`, and restores it if anything fails. Your data folder is never
touched by an update.

## Install

Download from the [latest release](https://github.com/itsramananshul/Roo/releases/latest):

- **macOS (Apple Silicon)**: `Roo-<version>-arm64.dmg`. Open it and drag **Roo** to
  Applications. An Intel build (`Roo-<version>-x64.dmg`) is attached only when one was
  built for that release.
- **Windows (x64)**: `Roo-<version>-x64-setup.exe`. Run it and follow the installer.

There is no Linux package. Step-by-step instructions are in
[docs/installation.mdx](docs/installation.mdx).

## Quick start

1. Launch Roo and open the side panel with **Alt+A** or the Roo toolbar button.
2. Connect a model: **Settings → AI & Agents**. Add a provider key, sign in with ChatGPT or
   Copilot, or click **Scan & refresh** to pick up Claude Code, Codex, OpenCode and other
   CLIs already installed on your machine.
3. Ask something about the page you're on, or give it a task: *"Pull every row of this
   table into a spreadsheet"*, *"Fill this form from the PDF I attached"*, *"Watch this page
   and tell me when the price changes."*
4. Choose how much it may do with the access-mode pill under the composer (**Full access**
   is the default).

## Where your data lives

Roo keeps everything in **the Roo data folder** in your user account:

- the SQLite database (conversations, memory, browsing memory, schedules and their runs,
  watches, playbooks, agents, providers, paired phones)
- the tool-output folder: documents the agent created, files it downloaded, captures
  (this is what the Files shelf shows)
- one sandbox folder per conversation
- the shared working folder for CLI agents, with the `CLAUDE.md` / `AGENTS.md`
  instructions Roo gives them
- downloaded update installers and the last install log

The data folder is `~/Library/Application Support/Roo/data` on macOS and
`%LOCALAPPDATA%\Roo\data` on Windows; downloaded updates go in `updates` next to it. Deleting a
conversation or a memory note in the app removes it from the database.

## Build from source

Roo's own code is the agent platform, a [Bun](https://bun.sh) 1.4 workspace under
[`packages/`](packages): the side-panel extension (`apps/app`), the local server
(`apps/server`) and the browser tool package (`packages/browser-mcp`). Its README is the
developer guide (install, typecheck, tests, the extension and server builds, and the dev
loop), and the `RELEASING.md` beside it describes how a release is cut. The
[contributing guide](docs/contributing.mdx) has the layout at a glance.

User documentation lives in [`docs/`](docs) (a Mintlify site). Engineering notes are in
[`docs/project`](docs/project).

## License

AGPL-3.0, see [LICENSE](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md) to get involved.

Built on [BrowserOS](https://github.com/browseros-ai/BrowserOS).
