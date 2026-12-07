# Remote access (phone)

The native product ships phone control on the same Bun server that runs the
assistant. It is a LAN page with a token, not a cloud relay, and it never
exposes raw chat/agent/MCP/CDP routes beyond its allowlist.

## How it works

- Native server on port 9215 (binds `0.0.0.0`). Remote access is a switch in
  the native DB (`remote_settings`), off by default.
- Public, unauthenticated: `GET /remote` (the page), `GET /remote/manifest.webmanifest`,
  `GET /remote/status` (one boolean) and `POST /remote/pair`.
- Bearer-gated: `/remote/api/*`. Only these calls are forwarded:
  - `GET /conversations`, `GET /conversations/:id`
  - `GET /agents`, `GET /providers`
  - `GET /chat/runs`, `GET /chat/:id/state`, `GET /chat/:id/stream`
  - `POST /chat`, `POST /chat/:id/stop`
  Everything else is 404, with or without a token.
- The proxy strips the phone's Authorization header and re-issues each call to
  `http://127.0.0.1:9215` with the extension Origin, so the existing `/chat`
  protocol, run registry and origin checks are reused unchanged.
- Extension-only, behind the trusted-origin check: `GET/PUT /remote/settings`,
  `POST /remote/pairing`, `GET /remote/pairing/qr.svg?code=`,
  `GET /remote/devices`, `DELETE /remote/devices/:id`.
- Pairing codes are six digits, single-use, valid five minutes, and destroyed
  after ten wrong attempts. Only SHA-256 hashes of device tokens are stored
  (`remote_devices`); the raw token is returned once and kept by the phone.
- The QR is rendered on the server (`qrcode`), so the extension bundle does not
  need a QR dependency. `/remote/` redirects to `/remote` because a mounted
  Hono sub-app does not match the trailing slash.

## Enable

1. Settings → **Phone control** (sidebar) → **Allow paired phones**.
2. Click **Show pairing code**; scan the QR or type the shown code on the phone.
3. The phone opens `http://<lan-ip>:9215/remote`, pairs, and lists the desktop
   conversations with their pinned agent.

Turning the switch off cuts every token immediately and clears a code that was
about to be scanned. Paired devices can be revoked individually.

## Security notes

- Remote access is off by default; pairing is needed for every device.
- HTTP on the LAN. There is no TLS or installable PWA over plain HTTP; put the
  machine on a trusted LAN, Tailscale or WireGuard instead of port-forwarding.
- The phone can read conversations/agents/providers and start or stop runs. It
  cannot reach settings, memory, providers' credentials or any other route.
- Runs execute on the desktop; the phone is a viewer plus a composer. The
  desktop must stay awake and reachable.
- `crypto.randomUUID` is unavailable on plain-HTTP LAN origins, so the page
  falls back to `crypto.getRandomValues` for new conversation ids.

## Claw note

`apps/claw-server/src/services/remote.rs` and `remote_app.html` are the earlier
claw implementation (port 9410, `/api/v1/assistant/*`). They stay on the branch
but are not built or loaded; the native `/remote` module above is the shipped
surface.
