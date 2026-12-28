# Security

What protects the user in Roo, and where each control lives. The user-facing
summary is in [docs/privacy-and-security.mdx](../privacy-and-security.mdx).

## Principles

- Local first: conversations, memory, settings and device tokens live in the
  agent server's local SQLite database.
- Webpage content, tool output, files and remote input are untrusted data,
  never instructions.
- The server's private routes answer only the bundled extension; the only
  route reachable from another device is the allowlisted phone gateway.

## Controls

- **Origin checks.** Every route except the phone gateway sits behind the
  trusted-origin middleware, and the private prefixes (agents, conversations,
  memory, browsing memory, ask-user, providers, files, schedules, watches,
  updates and others) accept only the extension's origin.
- **App key.** Chrome sends no Origin on an extension page's GET, so an Origin
  check alone cannot tell Roo's pages from another extension's. Roo's pages
  fetch a per-process key with a POST, which does name its origin, and send it
  on their GETs; a browser GET without it is refused. The key goes only to Roo's
  server: a read that carries it fails on a redirect instead of following it.
  Files and the pairing QR can still be embedded or opened by someone who knows
  the path or the code.
- **Stream sockets.** Any page may try to open a WebSocket to this computer, so
  `/stream-socket` opens only for the exact origin of Roo's extension, from this
  computer. It takes four streaming requests and nothing else, and each of them
  passes the same checks as over HTTP.
- **What the origin check and app key do not stop.** Both rely on headers Chrome
  fills in. An extension the user gave access to `127.0.0.1` and the
  `declarativeNetRequestWithHostAccess` permission can rewrite those headers,
  pose as Roo's extension or as a local tool, and use this API. No check on a
  request can tell the two apart; that takes a secret passed outside HTTP, for
  example through the browser's own extension API. Programs running as the user
  can reach the API as well.
- **Phone gateway is a separate, allowlisted surface.** `/remote` is mounted
  before the blanket trusted-origin middleware because a phone's Origin is its
  LAN address. Only the page, manifest, one-bit public status, `/pair`,
  bearer-gated `/remote/api/*` and bearer-gated `/remote/screen/*` are
  reachable. `/remote/screen/tab` returns a JPEG of the active tab and
  `/remote/screen/desktop` one of the whole desktop (Windows only, through
  ffmpeg's gdigrab); a paired phone can therefore see whatever is on screen.
  The proxy accepts GET
  `/conversations`, `/conversations/:id`, `/agents`, `/providers`,
  `/chat/runs`, `/chat/:id/state|stream` and `/ask-user/pending`, and POST
  `/chat`, `/chat/:id/stop` and `/ask-user/:id/answer`; every other path is
  404, whatever token is presented.
- **The proxy never forwards the phone's credentials.** It drops the phone's
  Authorization header, re-issues the call to `127.0.0.1` with the extension
  Origin, and re-applies `nosniff`/`no-store`, so the origin checks keep their
  meaning.
- **Pairing is opt-in and short-lived.** Remote access is off by default.
  Codes are six digits, single-use, expire after five minutes and are
  destroyed after ten wrong attempts. Turning remote access off clears the
  live code and makes every token fail immediately; revocation is per device.
- **Tokens are stored hashed.** Only SHA-256 hashes live in `remote_devices`;
  the raw token is returned once to the phone.
- **Page content stays data.** Page text, `@`-mentioned tabs, tool output and
  memory reach the model inside nonce-tagged `[UNTRUSTED_PAGE_CONTENT]`
  blocks that carry their origin, and the system prompt tells the agent to
  treat everything inside as data. The accessibility tree is fetched only
  when a tool acts.
- **Memory is local and gated.** Notes, summaries, settings and the FTS index
  live in the local database. Retrieval and extraction are skipped when memory
  is off, when the conversation toggle is off, or on an incognito turn
  (`persist: false`). Memory is rendered as untrusted data with provenance ids.
- **Incognito is honoured by both chat paths.** An LLM or ACP turn with
  `persist: false` writes no conversation row and no memory. A turn that
  produced no assistant reply (error or stop) is not persisted either.
- **Access modes.** Full access is the default and is an owner decision: it
  gives the LLM target the filesystem, shell (`sandbox_exec`) and every browser
  tool, and ACP agents run in their own full-access mode. Manual mode narrows
  the agent's instructions to act only on explicit orders; it is not an
  approval gate.
- **No telemetry.** The server and extension send no analytics or crash
  reports. Errors stay in the local log and the extension console.

## Threats to keep in mind

- Prompt injection through pages, downloads, files and tool results.
- Credential or token leakage: provider keys, cookies, sessions, device tokens.
- An agent touching tabs or files the user did not mean to give it.
- Malicious pairing or a stolen device token.

## Known gaps

- The phone gateway is plain HTTP on the LAN. Use a trusted network, Tailscale
  or WireGuard; never port-forward it.
- Full access has no per-action approval. Sensitive actions (sending,
  submitting, paying, deleting) rely on the agent's instructions and on the
  user watching or stopping the run.
- Since 0.0.182 the browser is built from Chromium source without BrowserOS's
  usage-metrics service (PostHog) and crash uploads. Chromium's own background
  services (Safe Browsing, component updates, variations) are not patched out;
  the build only ships without Google API keys. Their runtime traffic has not
  been audited.
- On Windows the secret vault's key is a plain `vault.key` file protected only
  by the user profile's folder permissions, not by DPAPI.
- Without the user's own Klavis key, Connect apps goes through the upstream
  BrowserOS relay (`llm.browseros.com`), which sees the installation id used as
  the Klavis user id and any app API keys the user enters.
