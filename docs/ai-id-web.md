# AI-IDE web app

AI-IDE is the existing React workspace hosted in a browser. The web server embeds the AI-IDE host on the machine where it runs, so agent sessions, files, Git, GitHub, and provider CLIs execute there rather than in the browser. The server automatically opens its launch directory as the first project when possible.

## Build and run

```sh
npm ci
npm run web:build
AI_ID_PORT=3773 npm run web:start
```

Open `http://127.0.0.1:3773/`. On first start the server prints an access key; it is also stored privately in `~/.ai-id/access-token`. Set `AI_ID_ACCESS_TOKEN` before the first start to choose it yourself. The application cookie is HttpOnly and SameSite=Strict.

Useful environment variables:

- `AI_ID_PORT` / `AI_ID_HOST`: listen address. Prefer loopback plus a TLS reverse proxy.
- `AI_ID_DATA_DIR`: server state, paired machines, sessions, and provider keys (default `~/.ai-id`).
- `AI_ID_DIST_DIR`: built static files (default `dist`).
- `AI_ID_HOST_PACKAGES`: directory containing `host-packages.json` and host tarballs for SSH bootstrap.
- `AI_ID_SECURE_COOKIES=1`: require HTTPS cookies behind a TLS proxy.
- `AI_ID_TRUSTED_TLS_PROXY=1`: the non-loopback listener is behind a TLS-terminating proxy; also enables Secure cookies.
- `AI_ID_ALLOW_INSECURE_HTTP=1`: deliberate plaintext private-network deployment. Without one of these two flags, AI-IDE refuses to bind a non-loopback plaintext listener.
- `AI_ID_DISABLE_LOCAL_LOGIN=1`: disable the one-click loopback sign-in button and always require the access key.
- `AI_ID_GITHUB_CLIENT_ID`: AI-IDE OAuth client ID for browser GitHub device sign-in. Without one, browser device sign-in is disabled and existing/manual `gh auth login` credentials are used.

## Integrated terminals

Terminal tabs use real pseudo-terminals on the host through a small embedded python3 helper (`host/pty-helper.py`), so interactive shells, full-screen programs, resizing, and shell exit codes all behave as they do on the desktop app. Linux and macOS hosts need only `python3` on `PATH`; no native Node modules are installed anywhere. Windows hosts and machines without python3 report a clear unsupported error instead of a broken terminal.

## Zero-setup onboarding and pairing

`npm run connect` starts the server (building it first when needed), opens a secure public tunnel, and prints a QR code plus a pairing link. Opening the link on any phone or laptop signs in automatically — no SSH knowledge, no manual setup.

The security model, end to end:

- The pairing link carries a **one-time pairing secret** in its URL fragment. Fragments never reach any server — not the tunnel edge, not the hosted frontend, not any log. The secret is pairing material only: it is never an API credential.
- Opening the link **redeems** the secret exactly once, inside a twelve-minute window, at the machine's `/web/pair/redeem` endpoint. Redemption mints a **device token** — a random per-device credential — and only that token is stored or sent anywhere. Additional devices mint fresh one-time links on the machine itself (`/web/pair/mint`, loopback + root credential only).
- Device tokens are the only bearer credential accepted cross-origin. They live per server instance in memory as SHA-256 digests, age out after thirty days, and die on server restart with explicit re-pairing. Signing out or calling `/web/device/revoke` revokes a device immediately — including closing every live event stream it could be listening on.
- The **root administrative key is server-local in every form**: bearer, cookie, and login all reject it unless the request Host is the machine's own loopback address. Tunnel connections all arrive from loopback sockets, so the Host header — never the peer address — is what proves server-local.
- Event streams run over WebSocket with **single-use thirty-second tickets** minted by an authenticated POST. The device token never appears in any URL, a leaked ticket is never replayable, and unlike SSE the stream passes through buffering proxies and tunnels intact.
- User-chosen pairing secrets are validated with zxcvbn (dictionaries, keyboard walks, repeats) since a guessable secret on a public tunnel is one casual guess away from a full shell. Passing secrets on the command line is refused because process lists and shell history are world-readable; use the `AI_ID_PASSWORD` environment variable or the generated key.
- The canonical hosted frontend (`https://ai-ide-psi.vercel.app`, override with `AI_ID_HOSTED_URL`) is a static shell: after pairing, the browser connects directly to your machine through the tunnel. Nothing is relayed through the host, and re-targeting an existing pairing to a different machine requires explicit confirmation showing both hostnames.

## Security posture

AI-IDE is a single-user trusted-operator control plane. Any valid web session can open arbitrary project folders on the server and run coding agents there. Do not expose it as multi-user shared hosting. Put it behind TLS and authentication-aware networking, keep the access key private, and use a firewall or private network/VPN for remote access. Direct loopback users can use one-click local sign-in; proxied or non-loopback deployments must use the access key.

Provider API keys entered in the browser are stored only in `provider-credentials.json` inside the server's private data directory with owner-only file permissions. They are never returned to the browser. They currently apply to the embedded server host; SSH-connected machines should use provider CLIs or credentials already present on those machines.

## SSH machines

Use the existing machine-connection flow in the project picker. AI-IDE can bootstrap a remote Linux/macOS/Windows host over SSH, pair it, and open a loopback SSH forward. When host packages are present, bootstrap uses a job-scoped reverse SSH forward and verifies the artifact SHA-256 before installing or upgrading the remote runtime. No inbound connection to the AI-IDE server is required.

Build the Linux host artifact for this checkout with:

```sh
npm run host:build
node host/package.mjs --target linux-x64
```

`npm run web:package` is intended for complete multi-target distribution builds.

## GitHub sign-in

Settings → GitHub can start GitHub device sign-in in the browser when `AI_ID_GITHUB_CLIENT_ID` is configured. AI-IDE opens GitHub, shows the one-time code, polls server-side, requests `repo`, `workflow`, `read:org`, and `offline_access` so browser sign-in can use the full repository surface, including pushes that change workflow files, then stores the OAuth credential in the server's private `github-auth.json` with owner-only permissions, refreshes it when GitHub returns refresh metadata, injects it only into the child environment of GitHub operations, and forwards it only to embedded, SSH-tunneled, HTTPS, or exact-loopback hosts that advertise the `github.requestAuth` capability. Git push/pull/sync/clone, pull-request, inbox, review-thread, CI-check, comment, and repository operations use the same scoped credential. With browser sign-in, AI-IDE executes its GitHub surface directly against GitHub's REST/GraphQL APIs even when `gh` is absent; existing `gh auth login` credentials continue to work as a fallback and are never copied into AI-IDE's store.

## Performance

The production web build is code-split, precompressed with Brotli and gzip, and serves hashed assets as immutable. Boot configuration is inlined into the HTML, so no bootstrap round trip gates first paint. The workspace sidebar and session panes load as separate chunks so the first composer shell does not carry the full workspace implementation. Small compatible IPC reads are multiplexed through one batch endpoint, visible remote transcripts use host long polling, and dynamic JSON responses over 1 KiB are compressed when the browser accepts compression. File-tree glyph resolution is batched on the server so the browser does not download the full 1.1 MB Material icon catalog. For public deployment, use a reverse proxy or CDN that provides TLS, HTTP/2 or HTTP/3, and compression passthrough.

## Verification

```sh
npm run test:web
npm run test:host
npm test
```

Current checkout validation: 5,588 frontend tests passed, 148 host tests passed (including the Windows bootstrap suite under real PowerShell), 14 web-server tests passed, and root/web/host TypeScript checks passed. On this Linux development machine, simulated fast-cellular first usable paint was below one second, warm workspace restore was about 0.3 seconds, loopback host invocation was sub-millisecond after warmup, and SSH-forwarded loopback host RPC was 1.6–2.8 ms (median 1.9 ms). The SSH upgrade path was verified live by SHA-256 equality between the served artifact and the installed runtime, service restart, runtime pruning, and host capability discovery. The Windows PowerShell bootstrap/installer path was verified end-to-end with real PowerShell 7.4.6 (MONOCODE_TEST_PWSH), including install, checksum enforcement, upgrade service restart, and bad-package rejection.
