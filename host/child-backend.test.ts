import { expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { readFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HostChildBackend } from "./child-backend";
import { REMOTE_PROVIDERS } from "../src/features/connections/model/protocol";

it("resolves every provider and runs only allowed provider commands", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-catalog-test-"));
  const file = join(directory, "provider.cjs");
  writeFileSync(file, "console.log(JSON.stringify(process.argv.slice(2)))");
  const backend = new HostChildBackend(
    Object.fromEntries(REMOTE_PROVIDERS.map((provider) => [provider, file])),
  );
  try {
    for (const provider of REMOTE_PROVIDERS) {
      const resolved = await backend.invoke<{ path: string; args?: string[] }>(
        `harness_resolve_${provider}`,
      );
      expect(resolved.path).toBe(file);
      if (provider === "antigravity")
        expect(resolved.args).toEqual(
          process.platform === "linux" ? ["--uid="] : [],
        );
    }
    const output = await backend.invoke<string>("harness_exec", {
      command: file,
      args: ["models", "--json"],
      binaryProvider: "fx",
      cwd: directory,
    });
    expect(JSON.parse(output)).toEqual(["models", "--json"]);
    const cleanupArgs = [
      "--no-auto-update",
      "sessions",
      "delete",
      "550e8400-e29b-41d4-a716-446655440000",
    ];
    const cleanupOutput = await backend.invoke<string>("harness_exec", {
      command: file,
      args: cleanupArgs,
      binaryProvider: "grok",
      cwd: directory,
    });
    expect(JSON.parse(cleanupOutput)).toEqual(cleanupArgs);
    await expect(
      backend.invoke("harness_exec", {
        command: file,
        args: ["-e", "console.log('unsafe')"],
        binaryProvider: "fx",
      }),
    ).rejects.toThrow("Unsupported headless catalog command");
    for (const args of [
      ["service", "status"],
      ["service", "start"],
      ["service", "get", "password"],
    ]) {
      const serviceOutput = await backend.invoke<string>("harness_exec", {
        command: file,
        args,
        binaryProvider: "opencode",
        cwd: directory,
      });
      expect(JSON.parse(serviceOutput)).toEqual(args);
    }
    for (const [provider, args] of [
      ["fx", ["service", "start"]],
      ["opencode", ["service", "stop"]],
      ["opencode", ["service get", "password"]],
      ["opencode", ["service", "get", "password", "--json"]],
      ["opencode", ["models --json"]],
      ["cursor", cleanupArgs],
      ["grok", ["--no-auto-update", "sessions", "delete", "--all"]],
      ["grok", ["--no-auto-update", "sessions", "delete", "../sessions"]],
      ["grok", [...cleanupArgs, "--all"]],
    ] as const) {
      await expect(
        backend.invoke("harness_exec", {
          command: file,
          args,
          binaryProvider: provider,
        }),
      ).rejects.toThrow("Unsupported headless catalog command");
    }
    writeFileSync(join(directory, "note.txt"), "host-owned transcript");
    expect(
      await backend.invoke("harness_read_text_file", {
        path: join(directory, "note.txt"),
      }),
    ).toBe("host-owned transcript");
    const transcript = "x".repeat(1024 * 1024 + 1);
    writeFileSync(join(directory, "large-transcript.txt"), transcript);
    expect(
      await backend.invoke("harness_read_text_file", {
        path: join(directory, "large-transcript.txt"),
      }),
    ).toBe(transcript);
  } finally {
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("bridges OpenCode HTTP and event streams on loopback", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/event") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write('data: {"type":"ready"}\n\n');
    } else {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"ok":true}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No server address");
  const backend = new HostChildBackend();
  const events: string[] = [];
  const unlisten = await backend.listen<{ data: string }>(
    "harness-sse",
    ({ payload }) => events.push(payload.data),
  );
  try {
    const base = `http://127.0.0.1:${address.port}`;
    expect(
      await backend.invoke("harness_http", { url: base, method: "GET" }),
    ).toEqual({ status: 200, body: '{"ok":true}' });
    await backend.invoke("harness_sse_open", {
      sessionId: "fixture",
      url: `${base}/event`,
    });
    await vi.waitFor(() => expect(events).toEqual(['{"type":"ready"}']));
    await backend.invoke("harness_sse_close", { sessionId: "fixture" });
    await expect(
      backend.invoke("harness_http", {
        url: "https://example.com/",
        method: "GET",
      }),
    ).rejects.toThrow("localhost");
  } finally {
    unlisten();
    await backend.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("runs the resolved Claude version fallback in headless mode", async () => {
  const backend = new HostChildBackend({ claude: process.execPath });
  try {
    const version = await backend.invoke<string>("harness_exec", {
      command: process.execPath,
      args: ["--version"],
      binaryProvider: "claude",
      cwd: process.cwd(),
    });
    expect(version.trim()).toBe(process.version);
    await expect(
      backend.invoke("harness_exec", {
        command: process.execPath,
        args: ["-e", "console.log('unsafe')"],
        binaryProvider: "claude",
      }),
    ).rejects.toThrow("Unsupported headless catalog command");
  } finally {
    await backend.close();
  }
});

it.each([false, true])("stops a provider tree (ignores SIGTERM: %s)", async (stubborn) => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-provider-tree-"));
  const file = join(directory, "provider.cjs");
  writeFileSync(
    file,
    `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', ${JSON.stringify(`${stubborn ? "process.on('SIGTERM', () => {});" : ""} console.log('ready'); setInterval(() => {}, 1000)`)}], { stdio: ['ignore', 'pipe', 'ignore'] });
child.stdout.once('data', () => console.log(JSON.stringify({ child: child.pid })));
setInterval(() => {}, 1000);
`,
  );
  const backend = new HostChildBackend();
  let descendant: number | undefined;
  const stopListening = await backend.listen<{ line: string }>(
    "harness-stdout",
    ({ payload }) => {
      descendant = JSON.parse(payload.line).child;
    },
  );
  try {
    await backend.invoke("harness_spawn", {
      sessionId: "tree",
      command: file,
      args: [],
      cwd: directory,
    });
    await vi.waitFor(() => expect(descendant).toBeTruthy());
    await backend.kill("tree");
    await vi.waitFor(
      () => expect(() => process.kill(descendant!, 0)).toThrow(),
      { timeout: 5000 },
    );
  } finally {
    stopListening();
    await backend.close();
    if (descendant) {
      try {
        process.kill(descendant, "SIGKILL");
      } catch {
        /* gone */
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

it("stops a provider tree when its host pipe closes unexpectedly", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-provider-crash-"));
  const treeFile = join(directory, "tree.json");
  const providerFile = join(directory, "provider.cjs");
  writeFileSync(
    providerFile,
    `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(treeFile)}, JSON.stringify({ provider: process.pid, descendant: descendant.pid }));
setInterval(() => {}, 1000);
`,
  );
  const guard = spawn(
    process.execPath,
    [resolve("build/host/provider-guard.mjs"), process.execPath, providerFile],
    {
      cwd: directory,
      stdio: ["pipe", "ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    },
  );
  let guardClosed = false;
  guard.once("close", () => {
    guardClosed = true;
  });
  let tree: { provider: number; descendant: number } | undefined;
  try {
    await vi.waitFor(() => expect(existsSync(treeFile)).toBe(true));
    tree = JSON.parse(readFileSync(treeFile, "utf8"));
    guard.stdio[3]?.destroy();
    await vi.waitFor(
      () => {
        expect(() => process.kill(tree!.provider, 0)).toThrow();
        expect(() => process.kill(tree!.descendant, 0)).toThrow();
      },
      { timeout: 5_000 },
    );
    // The guard's cwd keeps this directory locked on Windows until it exits.
    await vi.waitFor(() => expect(guardClosed).toBe(true), { timeout: 5_000 });
  } finally {
    guard.stdio[3]?.destroy();
    guard.kill("SIGKILL");
    for (const pid of [tree?.provider, tree?.descendant]) {
      if (pid)
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* gone */
        }
    }
    await vi.waitFor(() => expect(guardClosed).toBe(true), { timeout: 5_000 });
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}, 10_000);

it("does not pass the AI-IDE web access token to provider processes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-provider-env-"));
  const file = join(directory, "provider.cjs");
  writeFileSync(
    file,
    `console.log(JSON.stringify({ token: process.env.AI_ID_ACCESS_TOKEN ?? null, legacy: process.env.AIID_ACCESS_TOKEN ?? null, other: process.env.MONOCODE_ENV_TEST ?? null }));
setInterval(() => {}, 1000);
`,
  );
  process.env.AI_ID_ACCESS_TOKEN = "web-access-secret";
  process.env.AIID_ACCESS_TOKEN = "legacy-web-access-secret";
  process.env.MONOCODE_ENV_TEST = "preserved";
  const backend = new HostChildBackend();
  let seen: { token: string | null; legacy: string | null; other: string | null } | undefined;
  const stopListening = await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => {
    try {
      seen = JSON.parse(payload.line);
    } catch {
      // Ignore provider noise.
    }
  });
  try {
    await backend.invoke("harness_spawn", {
      sessionId: "env-check",
      command: file,
      args: [],
      cwd: directory,
    });
    await vi.waitFor(() => expect(seen).toEqual({ token: null, legacy: null, other: "preserved" }));
  } finally {
    stopListening();
    await backend.close();
    delete process.env.AI_ID_ACCESS_TOKEN;
    delete process.env.AIID_ACCESS_TOKEN;
    delete process.env.MONOCODE_ENV_TEST;
    rmSync(directory, { recursive: true, force: true });
  }
});

it("does not pass pairing or legacy web secrets into provider catalog commands", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-exec-env-"));
  const file = join(directory, "provider.cjs");
  writeFileSync(
    file,
    "console.log(process.env.AI_ID_PAIRING_SECRET || process.env.AI_ID_ACCESS_TOKEN || process.env.AIID_ACCESS_TOKEN ? 'leaked' : 'clean')",
  );
  process.env.AI_ID_PAIRING_SECRET = "pairing-secret";
  process.env.AI_ID_ACCESS_TOKEN = "access-secret";
  process.env.AIID_ACCESS_TOKEN = "legacy-access-secret";
  const backend = new HostChildBackend();
  try {
    expect(await backend.invoke("harness_exec", {
      command: file,
      args: ["--version"],
      binaryProvider: "codex",
      binaryPath: file,
      cwd: directory,
    })).toBe("clean\n");
  } finally {
    await backend.close();
    delete process.env.AI_ID_PAIRING_SECRET;
    delete process.env.AI_ID_ACCESS_TOKEN;
    delete process.env.AIID_ACCESS_TOKEN;
    rmSync(directory, { recursive: true, force: true });
  }
});

it("honors runtime provider binary overrides for resolution, exec validation, and spawn validation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-binary-override-"));
  const file = join(directory, "provider.cjs");
  writeFileSync(file, "console.log('override-version')");
  const backend = new HostChildBackend();
  try {
    expect(await backend.invoke("harness_runtime_binary_paths", {
      paths: { codex: file, ignored: "/tmp/ignored" },
    })).toEqual({ codex: file });
    expect(await backend.invoke("harness_resolve_configured", {
      provider: "codex",
      binaryPath: file,
    })).toEqual({ path: file });
    expect(await backend.invoke("harness_exec", {
      command: file,
      args: ["--version"],
      binaryProvider: "codex",
      binaryPath: file,
      cwd: directory,
    })).toBe("override-version\n");
    await expect(backend.invoke("harness_exec", {
      command: join(directory, "other.cjs"),
      args: ["--version"],
      binaryProvider: "codex",
      binaryPath: file,
      cwd: directory,
    })).rejects.toThrow("Unsupported headless catalog command");
    await expect(backend.invoke("harness_spawn", {
      sessionId: "override-mismatch",
      command: process.execPath,
      args: [],
      cwd: directory,
      binaryProvider: "codex",
      binaryPath: file,
    })).rejects.toThrow("validated binary");
  } finally {
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("implements harness update claim, latest-version lookup, and validated self-update", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-harness-update-"));
  const file = join(directory, "provider.cjs");
  writeFileSync(
    file,
    "if (process.argv[2] !== 'update') process.exit(2); console.log('updated');",
  );
  const backend = new HostChildBackend();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    expect(String(url)).toBe("https://registry.npmjs.org/@openai/codex/latest");
    return new Response(JSON.stringify({ version: "1.2.3" }), { status: 200 });
  }) as typeof fetch;
  try {
    expect(await backend.invoke("harness_update_check_claim")).toBe(true);
    expect(await backend.invoke("harness_update_check_claim")).toBe(false);
    expect(await backend.invoke("harness_latest_version", { provider: "codex" })).toBe("1.2.3");
    await expect(backend.invoke("harness_update", {
      command: join(directory, "other.cjs"),
      binaryProvider: "codex",
      binaryPath: file,
    })).rejects.toThrow("not a resolved harness CLI");
    await expect(backend.invoke("harness_update", {
      command: file,
      binaryProvider: "codex",
      binaryPath: file,
    })).resolves.toBeUndefined();
  } finally {
    globalThis.fetch = oldFetch;
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
