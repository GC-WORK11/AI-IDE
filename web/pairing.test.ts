import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { afterAll, beforeAll, expect, test } from "vitest";
import { WebSocket } from "ws";
import { startWebServer } from "./server";

const ROOT_TOKEN = "pairing-test-root-key";
const PAIRING_SECRET = "pairing-test-one-time-secret";

let server: Awaited<ReturnType<typeof startWebServer>>;
let root: string;
let base: string;
let deviceToken = "";
let firstRedemptionStatus = 0;

type RawResponse = { status: number; body: any };

function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<RawResponse> {
  const target = new URL(`${base}${path}`);
  return new Promise((resolvePromise, reject) => {
    const payload = JSON.stringify(body);
    const req = request(
      {
        method: "POST",
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: any = {};
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          resolvePromise({ status: response.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function openEventsWebSocket(ticket: string): Promise<void> {
  const url = `${base.replace(/^http/, "ws")}/web/events-ws?ticket=${encodeURIComponent(ticket)}`;
  return new Promise((resolvePromise, reject) => {
    const socket = new WebSocket(url);
    socket.once("open", () => {
      socket.close();
      resolvePromise();
    });
    socket.once("error", reject);
  });
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "ai-id-pairing-test-"));
  const dist = join(root, "dist");
  const data = join(root, "data");
  await mkdir(dist, { recursive: true });
  await writeFile(join(dist, "index.html"), "<html><body>AI-IDE</body></html>");
  await writeFile(join(dist, "monocode.png"), Buffer.from([0x89]));
  process.env.AI_ID_ACCESS_TOKEN = ROOT_TOKEN;
  process.env.AI_ID_PAIRING_SECRET = PAIRING_SECRET;
  server = await startWebServer({ port: 0, host: "127.0.0.1", dataDir: data, distDir: dist });
  base = `http://127.0.0.1:${server.port}`;
  const redeemed = await post(
    "/web/pair/redeem",
    { secret: PAIRING_SECRET },
    { "x-ai-id-request": "1" },
  );
  firstRedemptionStatus = redeemed.status;
  deviceToken = typeof redeemed.body.deviceToken === "string" ? redeemed.body.deviceToken : "";
});

afterAll(async () => {
  await server.close();
  await rm(root, { recursive: true, force: true });
  delete process.env.AI_ID_ACCESS_TOKEN;
  delete process.env.AI_ID_PAIRING_SECRET;
});

test("redeems a pairing secret into a device token exactly once", async () => {
  expect(firstRedemptionStatus).toBe(200);
  expect(deviceToken.length).toBeGreaterThan(24);

  const bootstrap = await fetch(`${base}/web/bootstrap`, {
    headers: { authorization: `Bearer ${deviceToken}` },
  });
  expect(bootstrap.status).toBe(200);

  const second = await post(
    "/web/pair/redeem",
    { secret: PAIRING_SECRET },
    { "x-ai-id-request": "1" },
  );
  expect(second.status).toBe(401);
});

test("mints fresh pairing secrets only for a loopback host header with the root key", async () => {
  const publicHost = await post(
    "/web/pair/mint",
    {},
    {
      authorization: `Bearer ${ROOT_TOKEN}`,
      host: "public.example",
    },
  );
  expect(publicHost.status).toBe(403);

  const loopback = await post(
    "/web/pair/mint",
    {},
    {
      authorization: `Bearer ${ROOT_TOKEN}`,
      host: `127.0.0.1:${server.port}`,
    },
  );
  expect(loopback.status).toBe(200);
  expect(typeof loopback.body.secret).toBe("string");
  expect(loopback.body.secret.length).toBeGreaterThan(24);
});

test("revoking a device token invalidates its outstanding event ticket", async () => {
  const control = await post(
    "/web/events-ticket",
    {},
    {
      authorization: `Bearer ${deviceToken}`,
      "x-ai-id-request": "1",
    },
  );
  expect(control.status).toBe(200);
  await expect(openEventsWebSocket(control.body.ticket)).resolves.toBeUndefined();

  const minted = await post(
    "/web/events-ticket",
    {},
    {
      authorization: `Bearer ${deviceToken}`,
      "x-ai-id-request": "1",
    },
  );
  expect(minted.status).toBe(200);

  const logout = await post(
    "/web/logout",
    {},
    { authorization: `Bearer ${deviceToken}` },
  );
  expect(logout.status).toBe(204);

  await expect(openEventsWebSocket(minted.body.ticket)).rejects.toThrow(/401/);
});
