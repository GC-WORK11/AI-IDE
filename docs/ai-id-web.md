# AI-IDE web app

AI-IDE is AI-IDE's existing React workspace hosted in a browser. The web server embeds the AI-IDE host on the machine where it runs, so agent sessions, files, Git, GitHub, and provider CLIs execute there rather than in the browser.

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

## Security posture

AI-IDE is a single-user trusted-operator control plane. Any valid web session can open arbitrary project folders on the server and run coding agents there. Do not expose it as multi-user shared hosting. Put it behind TLS and authentication-aware networking, keep the access key private, and use a firewall or private network/VPN for remote access.

Provider API keys entered in the browser are stored only in `provider-credentials.json` inside the server's private data directory with owner-only file permissions. They are never returned to the browser. They currently apply to the embedded server host; SSH-connected machines should use provider CLIs or credentials already present on those machines.

## SSH machines

Use the existing machine-connection flow in the project picker. AI-IDE can bootstrap a remote Linux/macOS/Windows host over SSH, pair it, and open a loopback SSH forward. When host packages are present, bootstrap uses a job-scoped reverse SSH forward and verifies the artifact SHA-256 before installing or upgrading the remote runtime. No inbound connection to the AI-IDE server is required.

Build the Linux host artifact for this checkout with:

```sh
npm run host:build
node host/package.mjs --target linux-x64
```

`npm run web:package` is intended for complete multi-target distribution builds.

## Performance

The production web build is code-split, precompressed with Brotli and gzip, and serves hashed assets as immutable. The workspace sidebar and session panes load as separate chunks so the first composer shell does not carry the full workspace implementation. Dynamic JSON responses over 1 KiB are compressed when the browser accepts compression. File-tree glyph resolution is batched on the server so the browser does not download the full 1.1 MB Material icon catalog. For public deployment, use a reverse proxy or CDN that provides TLS, HTTP/2 or HTTP/3, and compression passthrough.

## Verification

```sh
npm run test:web
npm run test:host
npm test
```
