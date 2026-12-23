import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { WebConnections } from "./connections";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function rpcServer(socketPath?: string) {
  const seen: { authorization?: string; body?: string } = {};
  const server: Server = createServer((request, response) => {
    seen.authorization = String(request.headers.authorization ?? "");
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.body = body;
      response.writeHead(200, { "Content-Type": "application/json" });
      const input = JSON.parse(body) as { method?: string };
      response.end(JSON.stringify({
        result: input.method === "environment.describe"
          ? { protocolVersion: 1, environmentId: "env-test", name: "fake-host", capabilities: [] }
          : { ok: true },
      }));
    });
  });
  await new Promise<void>((resolve) => {
    if (socketPath) server.listen(socketPath, resolve);
    else server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    seen,
    endpoint: socketPath
      ? `unix://${encodeURIComponent(socketPath)}`
      : `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
}

function tempStore() {
  const root = mkdtempSync(join(tmpdir(), "ai-id-machines-test-"));
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
  return { root, store: new WebConnections(root) };
}

describe("WebConnections", () => {
  it("verifies manual host credentials, persists them durably server-side, and hides them in API shape", async () => {
    const host = await rpcServer();
    const { root, store } = tempStore();
    const token = "a".repeat(43);
    const machine = await store.connect("", host.endpoint, token);
    expect(machine.name).toBe("fake-host");
    expect(machine).not.toHaveProperty("token");
    expect(host.seen.authorization).toBe(`Bearer ${token}`);

    const file = join(root, "remote-machines.json");
    const stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
    expect(stored[0].token).toBe(token);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(store.list()[0]).not.toHaveProperty("token");

    const result = await store.request(machine.id, "projects.list", {}) as { ok: boolean };
    expect(result.ok).toBe(true);
    const request = JSON.parse(host.seen.body ?? "{}") as Record<string, unknown>;
    expect(request.environmentId).toBe("env-test");
    expect(request.method).toBe("projects.list");
  });

  it.runIf(process.platform !== "win32")("uses unix streamlocal endpoints for host RPC when supplied by an SSH tunnel", async () => {
    const root = mkdtempSync(join(tmpdir(), "ai-id-unix-rpc-test-"));
    cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
    const socket = join(root, "host.sock");
    const host = await rpcServer(socket);
    const { store } = tempStore();
    const token = "b".repeat(43);
    const machine = {
      id: "machine-unix",
      name: "unix-host",
      endpoint: host.endpoint,
      environmentId: "env-test",
      token,
      ssh: null,
    };
    (store as unknown as { machines: Map<string, typeof machine> }).machines.set(machine.id, machine);
    const result = await store.request(machine.id, "projects.list", {}) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(host.seen.authorization).toBe(`Bearer ${token}`);
  });


  it("bounds host RPC responses instead of buffering unlimited memory", async () => {
    const server: Server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(`{"result":"${"x".repeat(17 * 1024 * 1024)}"}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { store } = tempStore();
    await expect(store.connect("large", endpoint, "c".repeat(43))).rejects.toThrow("too large");
  });

  it("rejects plain HTTP non-loopback endpoints and malformed device tokens", async () => {
    const { store } = tempStore();
    await expect(store.connect("bad", "http://example.com", "a".repeat(43))).rejects.toThrow(/HTTPS|loopback/);
    await expect(store.connect("bad", "https://example.com", "short")).rejects.toThrow(/device token/);
  });
});
