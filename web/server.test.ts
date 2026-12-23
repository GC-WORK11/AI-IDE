import { mkdtemp, mkdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { connect } from "node:net";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { githubCredentialTransportAllowed, startWebServer } from "./server";

const TOKEN = "web-server-test-access-key";
let server: Awaited<ReturnType<typeof startWebServer>>;
let root: string;
let base: string;
let cookie = "";

async function request(path: string, options: RequestInit = {}) {
  return fetch(`${base}${path}`, {
    redirect: "manual",
    ...options,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(options.headers ?? {}),
    },
  });
}

async function invoke(command: string, args: Record<string, unknown> = {}) {
  const response = await request("/web/invoke", {
    method: "POST",
    headers: { "content-type": "application/json", "x-ai-id-request": "1" },
    body: JSON.stringify({ command, args }),
  });
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "ai-id-web-test-"));
  const dist = join(root, "dist");
  const data = join(root, "data");
  await mkdir(join(dist, "assets"), { recursive: true });
  await writeFile(join(dist, "index.html"), "<html><head></head><body>AI-IDE</body></html>");
  await writeFile(join(dist, "assets", "app-abcdef12.js"), "console.log('ai-id')");
  await writeFile(join(dist, "assets", "app-abcdef12.js.br"), brotliCompressSync("brotli-test"));
  await writeFile(join(dist, "monocode.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(root, "outside.txt"), "outside");
  await symlink(join(root, "outside.txt"), join(dist, "escape.txt"));
  process.env.AI_ID_ACCESS_TOKEN = TOKEN;
  server = await startWebServer({ port: 0, host: "127.0.0.1", dataDir: data, distDir: dist });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.close();
  await rm(root, { recursive: true, force: true });
  delete process.env.AI_ID_ACCESS_TOKEN;
});


test("serves only the login logo before sign-in while other assets stay gated", async () => {
  const logo = await request("/monocode.png");
  expect(logo.status).toBe(200);
  expect(new Uint8Array(await logo.arrayBuffer())[0]).toBe(0x89);

  const script = await request("/assets/app-abcdef12.js");
  expect(script.status).toBe(302);
  expect(script.headers.get("location")).toBe("/login?next=%2Fassets%2Fapp-abcdef12.js");
});

test("gates the app behind the access key and creates an HttpOnly session", async () => {
  const anonymous = await request("/");
  expect(anonymous.status).toBe(302);
  expect(anonymous.headers.get("location")).toBe("/login?next=%2F");

  const local = await request("/web/login-local", { method: "POST" });
  expect(local.status).toBe(204);
  expect(local.headers.get("set-cookie")).toContain("HttpOnly");

  const bad = await request("/web/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: "wrong" }),
  });
  expect(bad.status).toBe(401);

  const good = await request("/web/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: TOKEN }),
  });
  expect(good.status).toBe(204);
  const setCookie = good.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("SameSite=Strict");
  cookie = setCookie.split(";")[0];

  const index = await request("/");
  expect(index.status).toBe(200);
  expect(index.headers.get("cache-control")).toBe("no-cache");
  const html = await index.text();
  expect(html).toContain("AI-IDE");
  expect(html).toContain("__AI_ID_BOOTSTRAP__");
  expect(html).toContain("defaultCwd");
});

test("serves immutable compressed assets and rejects symlink escapes", async () => {
  const asset = await request("/assets/app-abcdef12.js", {
    headers: { "accept-encoding": "br" },
  });
  expect(asset.status).toBe(200);
  expect(asset.headers.get("content-encoding")).toBe("br");
  expect(asset.headers.get("cache-control")).toContain("immutable");
  expect(await asset.text()).toBe("brotli-test");

  const escape = await request("/escape.txt");
  expect(escape.status).toBe(403);
});

test("batches simultaneous web commands with per-command results", async () => {
  const response = await request("/web/invoke-batch", {
    method: "POST",
    headers: { "content-type": "application/json", "x-ai-id-request": "1" },
    body: JSON.stringify({
      requests: [
        { command: "remote_machines", args: {} },
        { command: "home_dir", args: {} },
        { command: "definitely_not_a_command", args: {} },
      ],
    }),
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.result).toHaveLength(3);
  expect(body.result[0].error).toBe("Batch rejected before execution");
  expect(body.result[1].error).toBe("Batch rejected before execution");
  expect(body.result[2].error).toBe("This command cannot be batched");
});

test("rejects local one-click sign-in from a rebound host name", async () => {
  const status = await new Promise<number>((resolve, reject) => {
    const socket = connect(server.port, "127.0.0.1");
    let response = "";
    socket.on("connect", () => {
      socket.end(`POST /web/login-local HTTP/1.1\r\nHost: 127.evil.example:${server.port}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      response += chunk.toString("utf8");
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(Number(response.match(/^HTTP\/1\.1 (\d+)/)?.[1] ?? 0)));
  });
  expect(status).toBe(403);
});

test("registers the embedded local machine without exposing its token", async () => {
  const result = await invoke("remote_machines");
  expect(result.status).toBe(200);
  const machines = result.body.result as Array<Record<string, unknown>>;
  expect(machines.some((machine) => machine.id === "local")).toBe(true);
  expect(JSON.stringify(machines)).not.toContain(server.accessToken);
  expect(machines.every((machine) => !("token" in machine))).toBe(true);
});

test("stores and deletes provider credentials server-side", async () => {
  expect((await invoke("ai_id_provider_credentials_status")).body.result.claude).toBe(false);
  expect((await invoke("ai_id_provider_credential_set", { provider: "claude", value: "sk-ant-test" })).status).toBe(200);
  expect((await invoke("ai_id_provider_credentials_status")).body.result.claude).toBe(true);
  expect((await invoke("ai_id_provider_credential_delete", { provider: "claude" })).status).toBe(200);
  expect((await invoke("ai_id_provider_credentials_status")).body.result.claude).toBe(false);
});



test("browser GitHub device sign-in requires AI-IDE's own OAuth client", async () => {
  const result = await invoke("git_github_connect_begin");
  expect(result.status).toBe(400);
  expect(result.body.error ?? result.body.result?.error ?? "").toContain("AI_ID_GITHUB_CLIENT_ID");
  const cancelled = await invoke("git_github_connect_cancel", { jobId: "missing" });
  expect(cancelled.status).toBe(200);
});

test("serves only requested file icon glyphs", async () => {
  const result = await invoke("file_icons", {
    entries: [
      { key: "file", name: "example.ts", isDir: false, isOpen: false, isRoot: false },
      { key: "folder", name: "src", isDir: true, isOpen: false, isRoot: false },
      { key: "missing", name: "example.unknown-extension", isDir: false, isOpen: false, isRoot: false },
    ],
  });
  expect(result.status).toBe(200);
  const icons = result.body.result as Record<string, string>;
  expect(icons.file).toContain("<svg");
  expect(icons.folder).toContain("<svg");
  expect(icons.missing).toContain("<svg");
});

test("refuses accidental plaintext non-loopback deployment before starting a host", async () => {
  await expect(
    startWebServer({ port: 0, host: "0.0.0.0", dataDir: join(root, "public-data"), distDir: join(root, "dist") }),
  ).rejects.toThrow("AI_ID_TRUSTED_TLS_PROXY");
});

test("browser GitHub device sign-in polls pending, stores no token in responses, and connects", async () => {
  const clientId = "aiidtestclient123";
  const accessToken = "gho_test_device_token_12345678901234567890";
  const previousClient = process.env.AI_ID_GITHUB_CLIENT_ID;
  const originalFetch = global.fetch;
  let exchanges = 0;
  process.env.AI_ID_GITHUB_CLIENT_ID = clientId;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://github.com/login/device/code") {
      return new Response(JSON.stringify({
        device_code: "device-secret",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_in: 60,
        interval: 1,
      }), { status: 200 });
    }
    if (url === "https://github.com/login/oauth/access_token") {
      exchanges++;
      if (exchanges === 1) {
        return new Response(JSON.stringify({
          error: "authorization_pending",
          error_description: "pending",
        }), { status: 400 });
      }
      return new Response(JSON.stringify({
        access_token: accessToken,
        refresh_token: "refresh_test_token_12345678901234567890",
        expires_in: 3600,
        scope: "repo workflow read:org offline_access",
        token_type: "bearer",
      }), { status: 200 });
    }
    return originalFetch(input, init);
  }));
  try {
    const begun = await invoke("git_github_connect_begin");
    expect(begun.status).toBe(200);
    expect(begun.body.result.userCode).toBe("ABCD-1234");
    expect(JSON.stringify(begun.body)).not.toContain("device-secret");
    expect(JSON.stringify(begun.body)).not.toContain(accessToken);

    const first = await invoke("git_github_connect_poll", { jobId: begun.body.result.jobId });
    expect(first.body.result.status).toBe("pending");
    await new Promise((resolve) => setTimeout(resolve, 1050));
    const pending = await invoke("git_github_connect_poll", { jobId: begun.body.result.jobId });
    expect(pending.body.result.status).toBe("pending");
    await new Promise((resolve) => setTimeout(resolve, 1050));
    const connected = await invoke("git_github_connect_poll", { jobId: begun.body.result.jobId });
    expect(connected.body.result.status).toBe("connected");
    expect(JSON.stringify(connected.body)).not.toContain(accessToken);

    const status = await invoke("git_github_status");
    expect(status.body.result).toMatchObject({ connected: true, authenticated: true, oauth: true });
    expect(JSON.stringify(status.body)).not.toContain(accessToken);
    await invoke("git_github_disconnect");
  } finally {
    vi.unstubAllGlobals();
    if (previousClient === undefined) delete process.env.AI_ID_GITHUB_CLIENT_ID;
    else process.env.AI_ID_GITHUB_CLIENT_ID = previousClient;
  }
}, 10_000);

test("expired browser GitHub device sign-in cannot be polled", async () => {
  const previousClient = process.env.AI_ID_GITHUB_CLIENT_ID;
  const originalFetch = global.fetch;
  process.env.AI_ID_GITHUB_CLIENT_ID = "aiidtestclient123";
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "https://github.com/login/device/code") {
      return new Response(JSON.stringify({
        device_code: "expired-device-secret",
        user_code: "EXPR-0000",
        verification_uri: "https://github.com/login/device",
        expires_in: 0,
        interval: 1,
      }), { status: 200 });
    }
    return originalFetch(input, init);
  }));
  try {
    const begun = await invoke("git_github_connect_begin");
    expect(begun.status).toBe(200);
    const poll = await invoke("git_github_connect_poll", { jobId: begun.body.result.jobId });
    expect(poll.status).toBe(400);
    expect(poll.body.error).toContain("expired");
  } finally {
    vi.unstubAllGlobals();
    if (previousClient === undefined) delete process.env.AI_ID_GITHUB_CLIENT_ID;
    else process.env.AI_ID_GITHUB_CLIENT_ID = previousClient;
  }
});

test("rejects deceptive numeric hostnames for plaintext GitHub credential forwarding", () => {
  const machine = (endpoint: string) => ({ id: "m", name: "m", endpoint, token: "t", environmentId: "e" }) as any;
  expect(githubCredentialTransportAllowed(machine("http://127.evil.example:3000"))).toBe(false);
  expect(githubCredentialTransportAllowed(machine("http://127.1.2.3:3000"))).toBe(true);
  expect(githubCredentialTransportAllowed(machine("http://[::1]:3000"))).toBe(true);
});

test("honors exact accept-encoding q-values for compressed assets", async () => {
  const none = await request("/assets/app-abcdef12.js", {
    headers: { "accept-encoding": "br;q=0, gzip;q=0" },
  });
  expect(none.status).toBe(200);
  expect(none.headers.get("content-encoding")).toBeNull();
  expect(await none.text()).toBe("console.log('ai-id')");
});

test("does not serve a stale or escaped precompressed sibling", async () => {
  const dist = join(root, "dist");
  const source = join(dist, "assets", "fresh-abcdef12.js");
  const compressed = `${source}.br`;
  await writeFile(compressed, brotliCompressSync("stale"));
  await writeFile(source, "console.log('fresh-current')");
  await utimes(compressed, new Date(1_000), new Date(1_000));
  await utimes(source, new Date(2_000), new Date(2_000));

  const stale = await request("/assets/fresh-abcdef12.js", {
    headers: { "accept-encoding": "br" },
  });
  expect(stale.status).toBe(200);
  expect(await stale.text()).toBe("console.log('fresh-current')");

  const escapedSource = join(dist, "assets", "escaped-abcdef12.js");
  await writeFile(escapedSource, "console.log('inside-current')");
  await writeFile(join(root, "outside-br"), brotliCompressSync("outside"));
  await rm(`${escapedSource}.br`, { force: true });
  await symlink(join(root, "outside-br"), `${escapedSource}.br`);
  const escaped = await request("/assets/escaped-abcdef12.js", {
    headers: { "accept-encoding": "br" },
  });
  expect(escaped.status).toBe(200);
  expect(await escaped.text()).toBe("console.log('inside-current')");
});

test("rejects malformed encoded static paths and exposes asset etags without caching injected index html", async () => {
  expect((await request("/assets/%E0%A4%A")).status).toBe(403);
  const asset = await request("/assets/app-abcdef12.js", {
    headers: { "accept-encoding": "identity" },
  });
  expect(asset.status).toBe(200);
  const etag = asset.headers.get("etag");
  expect(etag).toBeTruthy();
  const cached = await request("/assets/app-abcdef12.js", {
    headers: { "accept-encoding": "identity", "if-none-match": etag! },
  });
  expect(cached.status).toBe(304);
  const index = await request("/");
  expect(index.status).toBe(200);
  expect(index.headers.get("etag")).toBeNull();
});
