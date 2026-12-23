import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer } from "ws";
import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { HostStore } from "../host/store";
import { HostEngine } from "../host/engine";
import { HostChildBackend } from "../host/child-backend";
import { hostProviders } from "../host/providers";
import { createHostServer } from "../host/server";
import {
  acquireHarnessBridge,
  configureChildBackend,
} from "../src/integrations/harness/core/child";
import {
  isRemoteProvider,
  REMOTE_PROVIDERS,
  type RemoteProvider,
} from "../src/features/connections/model/protocol";
import { version } from "../package.json";
import { WebConnections, type StoredMachine } from "./connections";
import { HostPackages } from "./host-packages";
import { writeFileDurably } from "./durable";

const MAX_BODY = 16 * 1024 * 1024;
const COOKIE = "ai_id_session";

type MaterialIconPack = {
  getIconSvg(name: string): string | undefined;
  getFileIcon(options: Record<string, string>): string;
  getFolderIcon(options: Record<string, unknown>): string;
};
let materialIconPack: Promise<MaterialIconPack> | null = null;

function loadMaterialIconPack(): Promise<MaterialIconPack> {
  materialIconPack ??= (async () => {
    const require = createRequire(import.meta.url);
    const packageEntry = require.resolve("react-material-icon-theme");
    const packageDir = resolve(dirname(packageEntry), "..");
    return import(pathToFileURL(join(packageDir, "dist/index.esm.js")).href) as Promise<MaterialIconPack>;
  })();
  return materialIconPack;
}


function compoundExtensions(fileName: string): string[] {
  const parts = fileName.split(".");
  const start = parts[0] === "" ? 1 : 0;
  const exts: string[] = [];
  for (let i = start + 1; i < parts.length; i++) exts.push(parts.slice(i).join("."));
  return exts;
}

function materialFileIcon(pack: MaterialIconPack, fileName: string): string {
  const key = fileName.toLowerCase();
  const fromName = pack.getFileIcon({ fileName: key, fallback: "", iconPack: "" });
  if (fromName) return fromName;
  for (const ext of compoundExtensions(key)) {
    const fromExt = pack.getFileIcon({ fileExtension: ext, fallback: "", iconPack: "" });
    if (fromExt) return fromExt;
  }
  return "file";
}

type GithubCredential = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  clientId: string;
  scope?: string;
  tokenType?: string;
};

type GithubDeviceJob = {
  id: string;
  clientId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
  cancelled: boolean;
  accessToken?: string;
  exchange?: Promise<void>;
};

const githubDeviceJobs = new Map<string, GithubDeviceJob>();
let githubCliStatusCache: { connected?: boolean; installed?: boolean; authenticated?: boolean; checkedAt: number } | null = null;
let githubCliStatusProbe: Promise<void> | null = null;
const GITHUB_DEVICE_SCOPE = "repo workflow read:org offline_access";

function githubClientId(): string {
  const value = process.env.AI_ID_GITHUB_CLIENT_ID?.trim();
  if (!value)
    throw new Error(
      "Browser GitHub sign-in needs an AI-IDE OAuth client ID. Set AI_ID_GITHUB_CLIENT_ID on the server, or run gh auth login manually.",
    );
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(value))
    throw new Error("AI_ID_GITHUB_CLIENT_ID is invalid");
  return value;
}

function validGithubToken(value: unknown): value is string {
  return typeof value === "string" && value.length >= 20 && value.length <= 4096 && !/\s/.test(value);
}

async function githubForm<T>(url: string, fields: Record<string, string>): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(15_000),
  });
  const value = await response.json().catch(() => ({})) as T & { error?: string; error_description?: string };
  if (!response.ok || value.error) {
    const detail = value.error_description ?? value.error ?? `GitHub returned HTTP ${response.status}`;
    throw new Error(value.error ? `${value.error}: ${detail}` : detail);
  }
  return value;
}

class GithubAuthStore {
  private credential: GithubCredential | null = null;
  private refresh: Promise<GithubCredential | null> | null = null;
  private revision = 0;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    try {
      const value = JSON.parse(await readFile(this.file, "utf8")) as GithubCredential;
      if (validGithubToken(value.accessToken) && typeof value.clientId === "string")
        this.credential = value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  current(): GithubCredential | null {
    return this.credential;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.writes.then(operation, operation);
    this.writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  revisionValue(): number {
    return this.revision;
  }

  bumpRevision(): void {
    this.revision++;
  }

  async save(credential: GithubCredential, expectedRevision?: number): Promise<boolean> {
    return this.enqueue(async () => {
      if (expectedRevision !== undefined && expectedRevision !== this.revision)
        return false;
      if (expectedRevision !== undefined && expectedRevision !== this.revision) return false;
      this.revision++;
      writeFileDurably(this.file, JSON.stringify(credential));
      this.credential = credential;
      return true;
    });
  }

  async clear(): Promise<void> {
    return this.enqueue(async () => {
      this.revision++;
      this.credential = null;
      await rm(this.file, { force: true });
    });
  }

  async usableToken(): Promise<string | null> {
    const current = this.credential;
    if (!current) return null;
    if (!current.expiresAt || current.expiresAt - Date.now() > 5 * 60_000)
      return current.accessToken;
    return (await this.refreshToken())?.accessToken ?? null;
  }

  private async refreshToken(): Promise<GithubCredential | null> {
    if (this.refresh) return this.refresh;
    this.refresh = (async () => {
      const current = this.credential;
      const revision = this.revision;
      if (!current?.refreshToken) return null;
      try {
        const value = await githubForm<{
          access_token?: string;
          refresh_token?: string;
          expires_in?: number;
          scope?: string;
          token_type?: string;
        }>("https://github.com/login/oauth/access_token", {
          client_id: current.clientId,
          grant_type: "refresh_token",
          refresh_token: current.refreshToken,
        });
        if (!validGithubToken(value.access_token))
          throw new Error("GitHub did not return a refreshed access token");
        const next: GithubCredential = {
          accessToken: value.access_token,
          refreshToken: value.refresh_token || current.refreshToken,
          expiresAt: value.expires_in ? Date.now() + value.expires_in * 1000 : undefined,
          clientId: current.clientId,
          scope: value.scope,
          tokenType: value.token_type,
        };
        if (revision !== this.revision) return null;
        await this.save(next, revision);
        return next;
      } catch (error) {
        if (/invalid_grant/i.test(String(error))) await this.clear();
        return null;
      } finally {
        this.refresh = null;
      }
    })();
    return this.refresh;
  }
}

async function finishGithubDeviceJob(job: GithubDeviceJob, store: GithubAuthStore): Promise<void> {
  const revision = store.revisionValue();
  const value = await githubForm<{
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    token_type?: string;
  }>(
    "https://github.com/login/oauth/access_token",
    {
      client_id: job.clientId,
      device_code: job.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    },
  );
  if (job.cancelled || !githubDeviceJobs.has(job.id))
    throw new Error("cancelled: GitHub sign-in was cancelled");
  if (!validGithubToken(value.access_token)) throw new Error("GitHub did not return an access token");
  const saved = await store.save({
    accessToken: value.access_token,
    refreshToken: value.refresh_token,
    expiresAt: value.expires_in ? Date.now() + value.expires_in * 1000 : undefined,
    clientId: job.clientId,
    scope: value.scope,
    tokenType: value.token_type,
  }, revision);
  job.accessToken = value.access_token;
  if (!saved || job.cancelled || !githubDeviceJobs.has(job.id)) {
    if (store.current()?.accessToken === value.access_token) await store.clear();
    throw new Error("cancelled: GitHub sign-in was cancelled");
  }
}

const PROVIDER_CREDENTIAL_ENV: Partial<Record<RemoteProvider, string>> = {
  claude: "ANTHROPIC_API_KEY",
  codex: "OPENAI_API_KEY",
};

async function loadProviderCredentials(dataDir: string): Promise<Record<string, string>> {
  try {
    const rows = JSON.parse(await readFile(join(dataDir, "provider-credentials.json"), "utf8")) as Record<string, string>;
    for (const [provider, value] of Object.entries(rows)) {
      const env = PROVIDER_CREDENTIAL_ENV[provider as RemoteProvider];
      if (env && typeof value === "string" && value) process.env[env] = value;
    }
    return rows;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {};
  }
}

async function saveProviderCredentials(dataDir: string, rows: Record<string, string>): Promise<void> {
  writeFileDurably(join(dataDir, "provider-credentials.json"), JSON.stringify(rows));
}


const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const LOGIN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI-IDE</title><style>
:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:hsl(240 0% 9%);color:#eee;font:14px/system-ui,-apple-system,Segoe UI,sans-serif}form{width:min(360px,calc(100vw - 32px));padding:24px;border:1px solid #ffffff1c;border-radius:16px;background:#ffffff08;box-shadow:0 24px 80px #0007}img{width:48px;height:48px}h1{margin:12px 0 4px;font-size:20px;font-weight:650}p{margin:0 0 18px;color:#aaa;line-height:1.45}input{box-sizing:border-box;width:100%;border:1px solid #ffffff24;border-radius:10px;background:#0003;color:#fff;padding:11px 12px;outline:none}input:focus{border-color:#7aa2ff}button{width:100%;margin-top:12px;border:0;border-radius:10px;background:#eef;color:#111;padding:11px 12px;font-weight:650;cursor:pointer}.local{background:transparent;color:#eef;border:1px solid #ffffff24}.error{min-height:18px;margin-top:10px;color:#ff8f8f;font-size:12px}</style></head><body><form method="post" action="/web/login"><img src="/monocode.png" alt=""><h1>AI-IDE</h1><p>Enter this server's access key. The key is printed in the server log on first start and stored in its private data directory.</p><input name="token" type="password" autocomplete="current-password" placeholder="Access key" required autofocus><button>Open AI-IDE</button><button class="local" type="button" id="local">Continue on this machine</button><div class="error"></div><script>(async()=>{
const safeNext=()=>{const raw=new URLSearchParams(location.search).get('next')||'/';const dest=new URL(raw,location.origin);return dest.origin===location.origin?raw:'/'};
const pairSecretRaw=(location.hash.match(/access=([^&]+)/)||[])[1];const pairSecret=pairSecretRaw?decodeURIComponent(pairSecretRaw):'';
if(pairSecret){
  history.replaceState(null,'',location.pathname+location.search);
  // A tunnel hiccup exactly here used to burn the one-shot secret while the
  // browser kept nothing. Reuse an existing same-origin pair first, and write
  // the new credential the instant redeem answers — before anything else can fail.
  const existing=(()=>{try{const ep=JSON.parse(localStorage.getItem('ai-id.pair')||'null');return ep&&ep.endpoint===location.origin?ep.token:null}catch{return null}})();
  if(existing){
    const reuse=await fetch('/web/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:existing})});
    if(reuse.ok){location.href=safeNext();return}
  }
  try{
    const rr=await fetch('/web/pair/redeem',{method:'POST',headers:{'content-type':'application/json','x-ai-id-request':'1'},body:JSON.stringify({secret:pairSecret})});
    if(rr.ok){
      const {deviceToken}=await rr.json();
      if(existing&&existing!==deviceToken)fetch('/web/device/revoke',{method:'POST',headers:{'content-type':'application/json','x-ai-id-request':'1','authorization':'Bearer '+existing},body:JSON.stringify({deviceToken:existing}),keepalive:true}).catch(()=>{})
      try{localStorage.setItem('ai-id.pair',JSON.stringify({endpoint:location.origin,token:deviceToken}))}catch{}
      const r=await fetch('/web/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:deviceToken})});
      if(r.ok){const raw=new URLSearchParams(location.search).get('next')||'/';const dest=new URL(raw,location.origin);location.href=dest.origin===location.origin?raw:'/'}
    }else document.querySelector('.error').textContent='This pairing link did not match a running server.';
  }catch{document.querySelector('.error').textContent='This pairing link did not match a running server.'}
}
if(location.search.includes('bad'))document.querySelector('.error').textContent='That access key did not match.';
document.getElementById('local').addEventListener('click',async()=>{const r=await fetch('/web/login-local',{method:'POST'});if(r.ok)location.href=safeNext();else document.querySelector('.error').textContent='Local one-click sign-in is unavailable here; use the access key.'});document.querySelector('form').addEventListener('submit',async(e)=>{e.preventDefault();const token=new FormData(e.target).get('token');const r=await fetch('/web/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token})});location.href=r.ok?safeNext():'/login?bad=1'})})()</script></form></body></html>`;

type WebBootstrap = {
  homeDir: string;
  defaultCwd: string;
  machine: string;
  project?: {
    environmentId: string;
    projectId: string;
    cwd: string;
  };
};

type EmbeddedHost = {
  store: HostStore;
  engine: HostEngine;
  backend: HostChildBackend;
  releaseBridge: () => void;
  server: ReturnType<typeof createHostServer>;
  port: number;
  close: () => Promise<void>;
};

async function readBody(request: IncomingMessage): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("Request is too large");
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function embeddedHost(dataDir: string): Promise<EmbeddedHost> {
  const store = new HostStore(join(dataDir, "host.db"));
  const backend = new HostChildBackend();
  configureChildBackend(backend);
  const releaseBridge = await acquireHarnessBridge();
  const available: RemoteProvider[] = [];
  const engine = new HostEngine(store, hostProviders);
  const scanProviders = (async () => {
    for (const provider of REMOTE_PROVIDERS) {
      try {
        await backend.resolve(provider);
        available.push(provider);
      } catch {
        // The descriptor reports only providers that are installed and resolvable.
      }
    }
  })();
  scanProviders.catch(() => undefined);
  const server = createHostServer(engine, available, undefined, scanProviders);
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Embedded host did not bind");
  const close = async () => {
    server.close();
    server.closeAllConnections();
    await scanProviders.catch(() => undefined);
    await engine.close();
    await backend.close();
    releaseBridge();
    store.close();
  };
  return { store, engine, backend, releaseBridge, server, port: address.port, close };
}

async function webDevice(store: HostStore, dataDir: string): Promise<{ token: string }> {
  const file = join(dataDir, "web-device.json");
  try {
    const saved = JSON.parse(await readFile(file, "utf8")) as { token?: string };
    if (saved.token && /^[\w-]{43}$/.test(saved.token) && store.authenticated(saved.token))
      return { token: saved.token };
  } catch {
    // Reissue below. A lost credential never locks out the server because it
    // can issue itself a replacement device credential locally.
  }
  const device = store.issueDevice("AI-IDE web server");
  writeFileDurably(file, JSON.stringify({ id: device.id, token: device.token }));
  return { token: device.token };
}

async function accessToken(dataDir: string): Promise<{ token: string; generated: boolean }> {
  if (process.env.AI_ID_ACCESS_TOKEN) {
    if (process.env.AI_ID_ACCESS_TOKEN.length < 12)
      throw new Error("AI_ID_ACCESS_TOKEN must be at least 12 characters");
    return { token: process.env.AI_ID_ACCESS_TOKEN, generated: false };
  }
  const file = join(dataDir, "access-token");
  try {
    const saved = (await readFile(file, "utf8")).trim();
    if (saved.length >= 32) return { token: saved, generated: false };
  } catch {
    // Generate below.
  }
  const token = randomBytes(32).toString("base64url");
  writeFileDurably(file, `${token}\n`);
  return { token, generated: true };
}

type PairingSecret = {
  secret: string;
  expiresAt: number;
  redeemed: boolean;
};

const PAIRING_SECRET_TTL_MS = 12 * 60 * 1000;

async function mintPairingSecret(dataDir: string, chosen?: string): Promise<PairingSecret> {
  // One-time, twelve minutes to live: a copied or leaked link cannot enroll
  // anything after its single use or after the window closes. The operator
  // may choose the secret themselves for the first pairing — it is pairing
  // material only, never an API credential, and it dies with its redemption.
  // Never written to disk: the connector generates and passes startup
  // secrets itself, and re-mints are returned to the loopback operator
  // directly, so no pairing secret — above all an operator-chosen one —
  // persists anywhere after its single use or expiry.
  const secret = chosen ?? randomBytes(24).toString("base64url");
  let alreadyIssued = false;
  if (chosen) {
    // Chosen secrets are one-boot-only material: the digest is ledgered at
    // mint time, so neither a redeemed nor an expired-but-copied link can
    // become valid again on a later boot. Re-pairing after the first window
    // goes through loopback-root minting, which is always fresh randomness.
    const digest = createHash("sha256").update(chosen).digest("hex");
    try {
      const used = await readFile(join(dataDir, "redeemed-pairing-digests"), "utf8");
      alreadyIssued = used.split("\n").some((line) => line.trim() === digest);
    } catch {
      // no ledger yet — first boot with this chosen secret
    }
    if (!alreadyIssued) {
      try {
        await appendFile(join(dataDir, "redeemed-pairing-digests"), `${digest}\n`, "utf8");
      } catch {
        // fail closed: without the ledger the one-boot guarantee cannot
        // outlive a restart, so this chosen secret must be dead on arrival.
        alreadyIssued = true;
      }
    }
  }
  return {
    secret,
    expiresAt: Date.now() + PAIRING_SECRET_TTL_MS,
    redeemed: alreadyIssued,
  };
}

function deviceTokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function githubCredentialTransportAllowed(machine: StoredMachine): boolean {
  if (machine.id === "local" || machine.ssh) return true;
  try {
    const url = new URL(machine.endpoint);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && loopbackSocketAddress(url.hostname);
  } catch {
    return false;
  }
}

const githubRequestAuthCapabilities = new Map<string, boolean>();
const githubRequestAuthCapabilityProbes = new Map<string, Promise<boolean>>();

async function supportsGithubRequestAuth(
  connections: WebConnections,
  machine: StoredMachine,
): Promise<boolean> {
  if (machine.id === "local") return true;
  const cached = githubRequestAuthCapabilities.get(machine.id);
  if (cached !== undefined) return cached;
  const existing = githubRequestAuthCapabilityProbes.get(machine.id);
  if (existing) return existing;
  const probe = (async () => {
    const descriptor = await connections.request<{ capabilities?: unknown }>(
      machine.id,
      "environment.describe",
      {},
    );
    const supported = Array.isArray(descriptor.capabilities) && descriptor.capabilities.includes("github.requestAuth");
    if (supported) githubRequestAuthCapabilities.set(machine.id, true);
    return supported;
  })().finally(() => {
    githubRequestAuthCapabilityProbes.delete(machine.id);
  });
  githubRequestAuthCapabilityProbes.set(machine.id, probe);
  return probe;
}

function loopbackIPv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => /^\d{1,3}$/.test(part) && (part === "0" || !part.startsWith("0")) ? Number(part) : -1);
  return octets[0] === 127 && octets.every((part) => part >= 0 && part <= 255);
}

function ipv6Bytes(address: string): number[] | null {
  let value = address.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (!value || value.includes("%")) return null;
  let embedded: number[] = [];
  const last = value.split(":").at(-1) ?? "";
  if (last.includes(".")) {
    const octets = last.split(".").map((part) => /^\d{1,3}$/.test(part) && (part === "0" || !part.startsWith("0")) ? Number(part) : -1);
    if (octets.length !== 4 || octets.some((part) => part < 0 || part > 255)) return null;
    embedded = [
      octets[0] * 256 + octets[1],
      octets[2] * 256 + octets[3],
    ];
    value = value.slice(0, -last.length) + "0:0";
  }
  if ((value.match(/::/g) ?? []).length > 1) return null;
  const [leftText, rightText] = value.includes("::") ? value.split("::") : [value, ""];
  const parse = (part: string) => /^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : -1;
  const left = leftText ? leftText.split(":").map(parse) : [];
  const right = rightText ? rightText.split(":").map(parse) : [];
  if (left.includes(-1) || right.includes(-1)) return null;
  if (!value.includes("::") && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  const parts = [...left, ...Array(missing).fill(0), ...right];
  if (embedded.length) parts.splice(-2, 2, ...embedded);
  if (parts.length !== 8) return null;
  return parts.flatMap((part) => [part >> 8, part & 255]);
}

function loopbackIPv6(address: string): boolean {
  const bytes = ipv6Bytes(address);
  if (!bytes) return false;
  if (bytes.slice(0, 15).every((part) => part === 0) && bytes[15] === 1) return true;
  return bytes.slice(0, 10).every((part) => part === 0)
    && bytes[10] === 255
    && bytes[11] === 255
    && bytes[12] === 127;
}

function loopbackSocketAddress(address: string | undefined): boolean {
  if (!address) return false;
  const host = address.trim().toLowerCase();
  return host === "localhost" || loopbackIPv4(host) || loopbackIPv6(host);
}

function loopbackHostHeader(value: string | undefined): boolean {
  if (!value) return false;
  const host = value.trim().toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "localhost" || loopbackIPv4(host) || loopbackIPv6(host);
}

function cookies(request: IncomingMessage): Map<string, string> {
  const out = new Map<string, string>();
  const raw = request.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    try {
      out.set(part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim()));
    } catch {
      // Malformed cookies simply fail authentication.
    }
  }
  return out;
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(value));
}


function sendJsonCompressed(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  const text = JSON.stringify(value);
  const body = Buffer.from(text);
  const encoding = String(request.headers["accept-encoding"] ?? "");
  let encoded = body;
  let contentEncoding: string | undefined;
  if (body.byteLength >= 1024 && encoding.includes("br")) {
    encoded = brotliCompressSync(body, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    });
    contentEncoding = "br";
  } else if (body.byteLength >= 1024 && encoding.includes("gzip")) {
    encoded = gzipSync(body, { level: 6 });
    contentEncoding = "gzip";
  }
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(contentEncoding ? { "Content-Encoding": contentEncoding, Vary: "Accept-Encoding" } : {}),
    "Content-Length": encoded.byteLength,
  });
  response.end(encoded);
}

function login(response: ServerResponse, error = false): void {
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
  response.end(LOGIN_PAGE.replace("</body>", error ? "<script>document.querySelector('.error').textContent='That access key did not match.'</script></body>" : "</body>"));
}

function parseRemotePath(path: unknown): { environmentId: string; hostPath: string } | null {
  if (typeof path !== "string" || !path.startsWith("remote://")) return null;
  const rest = path.slice("remote://".length).replace(/\\/g, "/");
  const index = rest.indexOf("/");
  if (index <= 0) return null;
  const environmentId = rest.slice(0, index);
  const tail = rest.slice(index + 1);
  const drive = /^[A-Za-z]:(?:\/|$)/.test(tail);
  return { environmentId, hostPath: drive ? tail : `/${tail}` };
}

function translateRemoteArgs(value: unknown): { value: unknown; environmentId?: string } {
  if (Array.isArray(value)) {
    let environmentId: string | undefined;
    const mapped = value.map((entry) => {
      const next = translateRemoteArgs(entry);
      if (next.environmentId) environmentId = next.environmentId;
      return next.value;
    });
    return { value: mapped, environmentId };
  }
  if (value && typeof value === "object") {
    let environmentId: string | undefined;
    const mapped = Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => {
        const next = translateRemoteArgs(entry);
        if (next.environmentId) environmentId = next.environmentId;
        return [key, next.value];
      }),
    );
    return { value: mapped, environmentId };
  }
  const remote = parseRemotePath(value);
  if (remote) return { value: remote.hostPath, environmentId: remote.environmentId };
  return { value };
}

const WEB_BATCH_COMMANDS = new Set([
  "remote_machines",
  "home_dir",
  "default_cwd",
  "file_icons",
  "list_dir",
  "list_project_files",
  "read_text_file",
  "read_binary_file",
  "read_file_preview",
  "stat_files",
  "git_diff_index",
  "git_diff_files",
  "git_diff_stats",
  "git_file_diff",
  "git_locate_files",
  "git_head_message",
  "git_pr_status",
  "git_history",
  "git_commit_files",
  "git_commit_file_diff",
  "git_staged_context",
  "git_range_context",
  "git_branches",
  "git_worktrees",
  "search_project",
  "git_github_status",
  "git_github_repo",
  "git_github_repositories",
  "git_github_work_items",
  "git_github_work_item",
  "git_github_work_item_details",
  "git_github_work_item_thread",
  "git_github_pr_diff",
  "git_github_pr_checks",
  "git_github_check_details",
]);

const WEB_BATCH_REMOTE_METHODS = new Set([
  "projects.list",
  "projects.browse",
  "sessions.list",
  "sessions.get",
  "git.branches",
  "git.worktrees",
]);

function webBatchCommandAllowed(command: string, args: unknown): boolean {
  if (command.startsWith("harness_resolve_")) return true;
  if (WEB_BATCH_COMMANDS.has(command)) return true;
  if (command !== "remote_request") return false;
  const method = args && typeof args === "object" && !Array.isArray(args)
    ? (args as { method?: unknown }).method
    : undefined;
  return WEB_BATCH_REMOTE_METHODS.has(String(method ?? ""));
}

const REMOTE_INVOKE_COMMANDS = new Set([
  "remote_machines",
  "remote_connect",
  "remote_disconnect",
  "remote_request",
  "remote_ssh_begin",
  "remote_ssh_reconnect",
  "remote_ssh_poll",
  "remote_ssh_answer",
  "remote_ssh_cancel",
]);

function githubCredentialCommand(command: unknown): boolean {
  return (
    typeof command === "string" &&
    (command.startsWith("git_github_") ||
      command.startsWith("github_monocode_") ||
      command === "github_star_monocode" ||
      ["clone_repo", "git_push", "git_pull", "git_sync", "git_pr_status", "git_pr_create"].includes(command))
  );
}

const HOST_WORKSPACE_DIRECT_COMMANDS = new Set([
  "clone_repo",
  "git_github_status",
  "git_github_repo",
  "git_github_repositories",
  "git_github_work_items",
  "git_github_work_item",
  "git_github_work_item_details",
  "git_github_work_item_thread",
  "git_github_work_item_comment",
  "git_github_pr_action",
  "git_github_pr_diff",
  "git_github_pr_checks",
  "git_github_check_details",
  "github_monocode_star_status",
  "github_star_monocode",
]);

function encodingAccepted(request: IncomingMessage, encoding: "br" | "gzip"): boolean {
  const header = String(request.headers["accept-encoding"] ?? "");
  let wildcard = false;
  for (const entry of header.split(",")) {
    const [token, ...parameters] = entry.trim().toLowerCase().split(";").map((part) => part.trim());
    let q = 1;
    for (const parameter of parameters) {
      const [name, value] = parameter.split("=", 2).map((part) => part.trim());
      if (name === "q") q = Number(value);
    }
    if (!(q > 0)) continue;
    if (token === encoding) return true;
    if (token === "*") wildcard = true;
  }
  return wildcard;
}

const COMPRESSIBLE_STATIC = new Set([".html", ".js", ".mjs", ".css", ".json", ".map", ".svg", ".txt", ".wasm"]);
const MAX_DYNAMIC_COMPRESS_BYTES = 24 * 1024 * 1024;
const staticCompressionCache = new Map<string, Buffer>();

function compressedStatic(file: string, info: { mtimeMs: number; size: number }, encoding: "br" | "gzip", input: Buffer): Buffer {
  const key = `${file}:${info.mtimeMs}:${info.size}:${encoding}`;
  const cached = staticCompressionCache.get(key);
  if (cached) {
    staticCompressionCache.delete(key);
    staticCompressionCache.set(key, cached);
    return cached;
  }
  const value = encoding === "br"
    ? brotliCompressSync(input, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
    : gzipSync(input);
  staticCompressionCache.set(key, value);
  if (staticCompressionCache.size > 32) staticCompressionCache.delete(staticCompressionCache.keys().next().value!);
  return value;
}

const indexHtmlCache = new Map<string, {
  key: string;
  body: Buffer;
  br: Buffer;
  gzip: Buffer;
}>();

async function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  root: string,
  bootstrap: WebBootstrap,
  sameOriginAuthed = false,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://local");
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    response.writeHead(403).end();
    return;
  }
  if (pathname.includes("\0")) {
    response.writeHead(403).end();
    return;
  }
  if (pathname === "/") pathname = "/index.html";
  const normalized = normalize(pathname).replace(/^([/\\])+/, "");
  let file = resolve(root, normalized);
  if (!file.startsWith(resolve(root) + sep) && file !== resolve(root)) {
    response.writeHead(403).end();
    return;
  }
  let info = await stat(file).catch(() => undefined);
  if (!info?.isFile() && !extname(file)) {
    file = join(root, "index.html");
    info = await stat(file).catch(() => undefined);
  }
  if (!info?.isFile()) {
    response.writeHead(404).end("Not found");
    return;
  }
  const canonicalRoot = await realpath(root).catch(() => undefined);
  const canonicalFile = await realpath(file).catch(() => undefined);
  if (!canonicalRoot || !canonicalFile || (!canonicalFile.startsWith(canonicalRoot + sep) && canonicalFile !== canonicalRoot)) {
    response.writeHead(403).end();
    return;
  }
  file = canonicalFile;
  info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) {
    response.writeHead(404).end("Not found");
    return;
  }
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  const immutable = /\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[^/]+$/.test(file);
  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Cache-Control": immutable ? "public, max-age=31536000, immutable" : file.endsWith("index.html") ? "no-cache" : "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Resource-Policy": "same-origin",
    ...(file.endsWith("index.html") ? {} : { ETag: etag }),
  };
  if (!file.endsWith("index.html") && request.headers["if-none-match"] === etag) {
    response.writeHead(304, headers).end();
    return;
  }
  if (file.endsWith("index.html")) {
    // Cookie-authenticated same-origin sessions get a runtime marker the
    // client uses to render their revocation path; the pair document does
    // not exist for them because the inline login flow redeems into the
    // HttpOnly cookie without ever loading the app bundle. The flag joins
    // the cache key so the two variants never mix.
    const cacheKey = `${file}:${info.mtimeMs}:${JSON.stringify(bootstrap)}:${sameOriginAuthed ? "1" : "0"}`;
    let cached = indexHtmlCache.get(file);
    if (cached?.key !== cacheKey) {
      const marker = sameOriginAuthed ? `<script>window.__AI_ID_SAME_ORIGIN__=1</script>` : "";
      const html = (await readFile(file, "utf8")).replace(
        "</head>",
        `<script>window.__AI_ID_BOOTSTRAP__=${JSON.stringify(bootstrap).replace(/</g, "\u003c")}</script>${marker}</head>`,
      );
      const body = Buffer.from(html);
      cached = {
        key: cacheKey,
        body,
        br: brotliCompressSync(body, {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
        }),
        gzip: gzipSync(body),
      };
      indexHtmlCache.clear();
      indexHtmlCache.set(file, cached);
    }
    const encoded = encodingAccepted(request, "br")
      ? ["br", cached.br] as const
      : encodingAccepted(request, "gzip")
        ? ["gzip", cached.gzip] as const
        : null;
    response.writeHead(200, {
      ...headers,
      ...(encoded ? { "Content-Encoding": encoded[0], Vary: "Accept-Encoding" } : {}),
      "Content-Length": encoded ? encoded[1].length : cached.body.length,
    });
    if (request.method !== "HEAD") response.end(encoded ? encoded[1] : cached.body);
    else response.end();
    return;
  }

  const extension = extname(file).toLowerCase();
  const compressible = COMPRESSIBLE_STATIC.has(extension) && info.size <= MAX_DYNAMIC_COMPRESS_BYTES;
  const compressedCandidates = [
    ...(compressible && encodingAccepted(request, "br") ? [["br", `${file}.br`] as const] : []),
    ...(compressible && encodingAccepted(request, "gzip") ? [["gzip", `${file}.gz`] as const] : []),
  ];
  for (const [contentEncoding, candidate] of compressedCandidates) {
    const canonical = await realpath(candidate).catch(() => undefined);
    if (!canonical || !canonical.startsWith(canonicalRoot + sep)) continue;
    const prepared = await stat(canonical).catch(() => undefined);
    if (!prepared?.isFile() || prepared.mtimeMs < info.mtimeMs) continue;
    headers["Content-Encoding"] = contentEncoding;
    headers.Vary = "Accept-Encoding";
    headers["Content-Length"] = String(prepared.size);
    response.writeHead(200, headers);
    if (request.method === "HEAD") response.end();
    else createReadStream(canonical).pipe(response);
    return;
  }

  if (compressible && (encodingAccepted(request, "br") || encodingAccepted(request, "gzip"))) {
    const contentEncoding = encodingAccepted(request, "br") ? "br" as const : "gzip" as const;
    const body = compressedStatic(file, info, contentEncoding, await readFile(file));
    headers["Content-Encoding"] = contentEncoding;
    headers.Vary = "Accept-Encoding";
    headers["Content-Length"] = String(body.length);
    response.writeHead(200, headers);
    response.end(request.method === "HEAD" ? undefined : body);
    return;
  }

  headers["Content-Length"] = String(info.size);
  if (compressible) headers.Vary = "Accept-Encoding";
  response.writeHead(200, headers);
  if (request.method === "HEAD") response.end();
  else createReadStream(file).pipe(response);
}

function loopbackBindHost(host: string): boolean {
  const value = host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  return value === "localhost" || value === "::1" || value.startsWith("127.");
}

export async function startWebServer(options: {
  port?: number;
  host?: string;
  dataDir?: string;
  distDir?: string;
} = {}) {
  const dataDir = resolve(options.dataDir ?? process.env.AI_ID_DATA_DIR ?? join(homedir(), ".ai-id"));
  const distDir = resolve(options.distDir ?? process.env.AI_ID_DIST_DIR ?? "dist");
  const requestedPort = options.port ?? Number(process.env.AI_ID_PORT ?? 3773);
  const requestedBind = options.host ?? process.env.AI_ID_HOST ?? "127.0.0.1";
  if (
    !loopbackBindHost(requestedBind) &&
    process.env.AI_ID_TRUSTED_TLS_PROXY !== "1" &&
    process.env.AI_ID_ALLOW_INSECURE_HTTP !== "1"
  ) {
    throw new Error(
      "Refusing plaintext non-loopback AI-IDE HTTP. Put it behind a TLS reverse proxy and set AI_ID_TRUSTED_TLS_PROXY=1, or set AI_ID_ALLOW_INSECURE_HTTP=1 for a deliberate private-network deployment.",
    );
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const providerCredentials = await loadProviderCredentials(dataDir);
  const githubAuth = new GithubAuthStore(join(dataDir, "github-auth.json"));
  await githubAuth.load();
  const host = await embeddedHost(dataDir);
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const packageCandidates = [
    process.env.AI_ID_HOST_PACKAGES,
    resolve("build/host-packages"),
    join(moduleDir, "../build/host-packages"),
    join(moduleDir, "../host-packages"),
  ].filter((value): value is string => Boolean(value));
  let hostPackages: HostPackages | null = null;
  for (const candidate of packageCandidates) {
    hostPackages = await HostPackages.load(candidate);
    if (hostPackages) break;
  }
  let bootstrapProject: WebBootstrap["project"];
  try {
    const opened = await host.engine.openProject(process.cwd());
    bootstrapProject = {
      environmentId: host.store.environmentId,
      projectId: opened.id,
      cwd: opened.cwd,
    };
  } catch {
    // The server still starts when its launch directory cannot be a project.
  }
  const connections = new WebConnections(dataDir, hostPackages);
  await connections.load();
  const device = await webDevice(host.store, dataDir);
  const bootstrap: WebBootstrap = {
    homeDir: homedir(),
    defaultCwd: bootstrapProject
      ? `remote://${bootstrapProject.environmentId}/${bootstrapProject.cwd.replace(/\\/g, "/").replace(/^\/+/, "")}`
      : process.cwd(),
    machine: hostname(),
    ...(bootstrapProject ? { project: bootstrapProject } : {}),
  };
  const self: StoredMachine = {
    id: "local",
    name: `${hostname()} (this machine)`,
    endpoint: `http://127.0.0.1:${host.port}`,
    environmentId: host.store.environmentId,
    token: device.token,
    ssh: null,
  };
  await connections.upsert(self);
  const access = await accessToken(dataDir);
  // The share credential lives in a root-only file, not the environment:
  // every launcher path — connect, watchdog, manual — then serves the same
  // enrollments with zero coordination, rotation is rewrite-and-restart,
  // and the secret never appears in any process environment. An operator
  // env var still wins for deliberate one-off overrides.
  let bootShareSecret = process.env.AI_ID_SHARE_SECRET ?? "";
  if (!bootShareSecret) {
    try {
      bootShareSecret = (await readFile(join(dataDir, "share-secret"), "utf8")).trim();
    } catch {
      bootShareSecret = "";
    }
  }
  let pairing = await mintPairingSecret(dataDir, process.env.AI_ID_PAIRING_SECRET || undefined);
  // Machine-control secrets are read once at boot and then dropped from the
  // process environment: anything that can inspect or inherit the server env
  // later — crash dumps, /proc, debugging hooks — must not find live
  // enrollment material in it.
  delete process.env.AI_ID_PAIRING_SECRET;
  delete process.env.AI_ID_SHARE_SECRET;
  /** Only each token's SHA-256 is ever held — memory or disk disclosure never
   * yields a usable credential. The digests persist across restarts: forcing
   * every paired browser to re-pair after a routine restart strands users who
   * have no console access to the machine, which is the normal case for a
   * self-hosted remote box. Revocation stays explicit through /web/logout. */
  const deviceTokens = new Map<string, { createdAt: number }>();
  const deviceLedgerPath = join(dataDir, "device-token-digests");
  try {
    const persisted = await readFile(deviceLedgerPath, "utf8");
    for (const line of persisted.split("\n")) {
      const [digest, created] = line.trim().split(" ");
      if (digest && /^[0-9a-f]{64}$/.test(digest)) {
        deviceTokens.set(digest, { createdAt: Number(created) || Date.now() });
      }
    }
  } catch {
    // First boot — no devices paired yet.
  }
  // Serialized: concurrent writers sharing one staging path would interleave
  // partial files, and callers await the chain so a revocation is durable
  // before its success answer leaves the server.
  let deviceLedgerWrite: Promise<void> = Promise.resolve();
  const persistDeviceTokens = () => {
    // Chain from the recovered tail: one failed write must not poison every
    // later write, and the caller's await still sees ITS OWN failure.
    deviceLedgerWrite = deviceLedgerWrite.catch(() => undefined).then(async () => {
      const lines = [...deviceTokens.entries()].map(([digest, entry]) => `${digest} ${entry.createdAt}`);
      const staging = `${deviceLedgerPath}.tmp`;
      await writeFile(staging, lines.join("\n") + (lines.length ? "\n" : ""), { encoding: "utf8", mode: 0o600 });
      await rename(staging, deviceLedgerPath);
    });
    return deviceLedgerWrite;
  };
  const secureCookies = process.env.AI_ID_SECURE_COOKIES === "1" || process.env.AI_ID_TRUSTED_TLS_PROXY === "1";
  // Per-request TLS detection: behind a tunnel or reverse proxy the scheme
  // arrives in forwarding headers even when the socket itself is plaintext.
  const requestIsHttps = (request: IncomingMessage) => {
    if (secureCookies) return true;
    const forwarded = request.headers["x-forwarded-proto"];
    if (typeof forwarded === "string" && forwarded.split(",")[0]?.trim() === "https") return true;
    const cfVisitor = request.headers["cf-visitor"];
    return typeof cfVisitor === "string" && cfVisitor.includes('"scheme":"https"');
  };
  // Single-use event tickets: minted by an authenticated POST, random 192
  // bits, thirty seconds to live, deleted on first use. The long-lived access
  // key never appears in any WebSocket or EventSource URL.
  const eventTickets = new Map<string, number>();
  const mintEventTicket = () => {
    const ticket = randomBytes(24).toString("base64url");
    eventTickets.set(ticket, Date.now() + 30_000);
    if (eventTickets.size > 256) {
      const now = Date.now();
      for (const [key, expiry] of eventTickets) if (expiry <= now) eventTickets.delete(key);
      if (eventTickets.size > 256) eventTickets.delete(eventTickets.keys().next().value!);
    }
    return ticket;
  };
  const redeemEventTicket = (ticket: string) => {
    const expiry = eventTickets.get(ticket);
    eventTickets.delete(ticket);
    return expiry !== undefined && expiry > Date.now();
  };
  const closeEventClients = () => {
    // Tickets minted before revocation would otherwise stay redeemable for
    // their remaining seconds — a retired device could re-open the stream it
    // just lost. They die with the credential that minted them.
    eventTickets.clear();
    for (const client of [...wsClients]) {
      try {
        client.close();
      } catch {
        /* already closed */
      }
    }
    wsClients.clear();
    for (const client of [...eventClients]) {
      try {
        client.end();
      } catch {
        /* already closed */
      }
    }
    eventClients.clear();
  };
  let wsServer: WebSocketServer | null = null;
  const wsClients = new Set<{ send: (data: string) => void; close: () => void; bufferedAmount?: number }>();
  const eventClients = new Set<ServerResponse>();
  const broadcastEvent = (event: string, payload: unknown) => {
    const message = JSON.stringify({ event, payload });
    for (const client of [...wsClients]) {
      try {
        if ((client.bufferedAmount ?? 0) > 4 * 1024 * 1024) {
          wsClients.delete(client);
          client.close();
          continue;
        }
        client.send(message);
      } catch {
        wsClients.delete(client);
      }
    }
    const frame = `data: ${message}\n\n`;
    for (const client of [...eventClients]) {
      try {
        client.write(frame);
        // A client reading too slowly otherwise grows server memory without
        // bound behind high-volume terminal output; dropping it forces a
        // clean reconnect instead of an unbounded buffer.
        if (client.writableLength > 4 * 1024 * 1024) {
          eventClients.delete(client);
          client.destroy();
        }
      } catch {
        eventClients.delete(client);
      }
    }
  };
  for (const event of ["harness-stdout", "harness-stderr", "harness-exit", "harness-sse", "harness-sse-end", "pty-data", "pty-exit"]) {
    await host.backend.listen(event, ({ payload }) => broadcastEvent(event, payload));
  }

  const DEVICE_TOKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
  const isDeviceToken = (token: string) => {
    const entry = deviceTokens.get(deviceTokenDigest(token));
    if (!entry) return false;
    // Device credentials age out on their own rather than only at restart:
    // a month is generous for one operator's devices, and re-pairing is a
    // scan away. Expired entries are dropped as they are seen.
    if (entry.createdAt + DEVICE_TOKEN_MAX_AGE_MS <= Date.now()) {
      deviceTokens.delete(deviceTokenDigest(token));
      // Hygiene sweep, not a revocation: the credential is already dead by
      // age, so a lost ledger write resurrects nothing usable.
      void persistDeviceTokens().catch(() => undefined);
      return false;
    }
    return true;
  };
  const authorized = (request: IncomingMessage) => {
    const bearer = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (bearer) {
      // Cross-origin machine access requires a redemption-issued device
      // token; the root administrative key never leaves the server operator's
      // hands and is rejected as a bearer everywhere.
      if (isDeviceToken(bearer)) return true;
      const origin = request.headers.origin;
      // The root administrative key is server-local. Loopback sockets prove
      // nothing here — every tunnel connection also arrives from 127.0.0.1 —
      // so the request Host decides: the root key answers only when the
      // caller dialed this machine's own loopback address, never a public
      // tunnel or LAN name.
      if (!origin && loopbackHostHeader(request.headers.host) && sameSecret(bearer, access.token))
        return true;
    }
    const origin = request.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== request.headers.host) return false;
      } catch {
        return false;
      }
    }
    // Cookie sessions are same-origin only. Root-key cookies count only on
    // this machine's own loopback address — the root credential is
    // server-local in every form, so a public tunnel never answers to it,
    // while device-token cookies work anywhere.
    const cookie = cookies(request).get(COOKIE);
    if (!cookie) return false;
    if (isDeviceToken(cookie)) return true;
    return loopbackHostHeader(request.headers.host) && sameSecret(cookie, access.token);
  };

  const invoke = async (command: string, args: Record<string, unknown>): Promise<unknown> => {
    switch (command) {
      case "remote_machines":
        return connections.list();
      case "remote_connect":
        return connections.connect(String(args.name ?? ""), String(args.url ?? ""), String(args.token ?? ""));
      case "remote_disconnect": {
        const machineId = String(args.machineId ?? "");
        if (machineId === "local") throw new Error("The embedded AI-IDE machine cannot be disconnected.");
        githubRequestAuthCapabilities.delete(machineId);
        return connections.disconnect(machineId);
      }
      case "remote_request": {
        const machine = connections.stored(String(args.machineId ?? ""));
        const method = String(args.method ?? "");
        let params = args.params ?? {};
        if (
          method === "workspace.run" &&
          params &&
          typeof params === "object" &&
          !Array.isArray(params) &&
          githubCredentialTransportAllowed(machine)
        ) {
          const envelope = { ...(params as Record<string, unknown>) };
          if (
            githubCredentialCommand(envelope.command) &&
            envelope.args &&
            typeof envelope.args === "object" &&
            !Array.isArray(envelope.args)
          ) {
            const token = await githubAuth.usableToken();
            if (token) {
              if (!(await supportsGithubRequestAuth(connections, machine)))
                throw new Error("Upgrade this machine's AI-IDE host to use browser GitHub sign-in.");
              envelope.args = {
                ...(envelope.args as Record<string, unknown>),
                githubToken: token,
              };
            }
          }
          params = envelope;
        }
        return connections.request(machine.id, method, params);
      }
      case "remote_ssh_begin":
        return connections.beginSsh(
          String(args.target ?? ""),
          String(args.name ?? ""),
          typeof args.port === "number" ? args.port : null,
        );
      case "remote_ssh_reconnect": {
        const machineId = String(args.machineId ?? "");
        githubRequestAuthCapabilities.delete(machineId);
        return connections.reconnectSsh(machineId, args.upgrade === true);
      }
      case "remote_ssh_poll":
        return connections.sshJob(String(args.jobId ?? "")).view();
      case "remote_ssh_answer":
        connections.sshJob(String(args.jobId ?? "")).answer(
          String(args.promptId ?? ""),
          String(args.answer ?? ""),
        );
        return null;
      case "remote_ssh_cancel":
        connections.sshJob(String(args.jobId ?? "")).cancel();
        return null;
      case "git_github_connect_begin": {
        const now = Date.now();
        for (const [id, job] of githubDeviceJobs) {
          if (job.expiresAt <= now) githubDeviceJobs.delete(id);
        }
        const clientId = githubClientId();
        const value = await githubForm<{
          device_code: string;
          user_code: string;
          verification_uri: string;
          verification_uri_complete?: string;
          expires_in: number;
          interval: number;
        }>("https://github.com/login/device/code", {
          client_id: clientId,
          scope: GITHUB_DEVICE_SCOPE,
        });
        const intervalMs = Math.max(1, value.interval) * 1000;
        const job: GithubDeviceJob = {
          id: randomBytes(12).toString("base64url"),
          clientId,
          deviceCode: value.device_code,
          userCode: value.user_code,
          verificationUri: value.verification_uri_complete || value.verification_uri,
          expiresAt: now + value.expires_in * 1000,
          intervalMs,
          nextPollAt: now + intervalMs,
          cancelled: false,
        };
        githubDeviceJobs.set(job.id, job);
        return {
          jobId: job.id,
          userCode: job.userCode,
          verificationUri: job.verificationUri,
          expiresAt: job.expiresAt,
          intervalMs: job.intervalMs,
        };
      }
      case "git_github_connect_poll": {
        const job = githubDeviceJobs.get(String(args.jobId ?? ""));
        if (!job) throw new Error("GitHub sign-in is no longer active");
        const pending = () => ({
          status: "pending",
          retryAfterMs: Math.max(250, job.nextPollAt - Date.now()),
        });
        if (Date.now() > job.expiresAt) {
          githubDeviceJobs.delete(job.id);
          throw new Error("GitHub sign-in expired; start again");
        }
        if (Date.now() < job.nextPollAt) return pending();
        job.nextPollAt = Date.now() + job.intervalMs;
        job.exchange ??= finishGithubDeviceJob(job, githubAuth);
        try {
          await job.exchange;
          githubDeviceJobs.delete(job.id);
          return { status: "connected" };
        } catch (error) {
          job.exchange = undefined;
          const message = error instanceof Error ? error.message : String(error);
          if (/authorization_pending/i.test(message)) return pending();
          if (/slow_down/i.test(message)) {
            job.intervalMs += 5_000;
            job.nextPollAt = Date.now() + job.intervalMs;
            return pending();
          }
          githubDeviceJobs.delete(job.id);
          throw new Error(message);
        }
      }
      case "git_github_connect_cancel": {
        const job = githubDeviceJobs.get(String(args.jobId ?? ""));
        if (job) {
          job.cancelled = true;
          githubAuth.bumpRevision();
          if (job.accessToken && githubAuth.current()?.accessToken === job.accessToken)
            await githubAuth.clear();
        }
        githubDeviceJobs.delete(String(args.jobId ?? ""));
        return null;
      }
      case "git_github_disconnect": {
        for (const [id, job] of githubDeviceJobs) {
          job.cancelled = true;
          githubDeviceJobs.delete(id);
        }
        await githubAuth.clear();
        return null;
      }
      case "git_github_status": {
        const probeCli = async () => {
          const base = await connections.request(self.id, "workspace.run", {
            command,
            args: {},
          }) as { connected?: boolean; installed?: boolean; authenticated?: boolean };
          githubCliStatusCache = { ...base, checkedAt: Date.now() };
        };
        const token = await githubAuth.usableToken();
        if (token) {
          if (!githubCliStatusCache || Date.now() - githubCliStatusCache.checkedAt > 30_000) {
            githubCliStatusProbe ??= probeCli()
              .catch(() => undefined)
              .finally(() => {
                githubCliStatusProbe = null;
              });
          }
          return {
            ...(githubCliStatusCache ?? {}),
            connected: true,
            authenticated: true,
            oauth: true,
            oauthConfigured: Boolean(process.env.AI_ID_GITHUB_CLIENT_ID?.trim()),
          };
        }
        await (githubCliStatusProbe ??= probeCli()
          .catch(() => undefined)
          .finally(() => {
            githubCliStatusProbe = null;
          }));
        return {
          ...(githubCliStatusCache ?? {}),
          oauthConfigured: Boolean(process.env.AI_ID_GITHUB_CLIENT_ID?.trim()),
        };
      }
      case "file_icons": {
        if (!Array.isArray(args.entries) || args.entries.length > 300) throw new Error("Invalid file icons request");
        const entries = args.entries.map((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid file icons request");
          const row = entry as Record<string, unknown>;
          const key = String(row.key ?? "");
          const name = String(row.name ?? "");
          if (!/^[a-zA-Z0-9_-]{1,80}$/.test(key) || !name || name.length > 500 || name.includes("\0")) throw new Error("Invalid file icons request");
          return { key, name, isDir: row.isDir === true, isOpen: row.isOpen === true, isRoot: row.isRoot === true };
        });
        const pack = await loadMaterialIconPack();
        return Object.fromEntries(entries.map((entry) => {
          const icon = entry.isDir
            ? pack.getFolderIcon({ folderName: entry.name, isOpen: entry.isOpen, isRoot: entry.isRoot })
            : materialFileIcon(pack, entry.name);
          return [entry.key, pack.getIconSvg(icon) ?? ""];
        }));
      }
      case "home_dir":
        return homedir();
      case "default_cwd":
        return bootstrap.defaultCwd;
      case "take_window_transfer":
        return null;
      case "harness_runtime_binary_paths":
        return host.backend.invoke(command, args);
      case "app_cli_path":
        return process.execPath;
      case "ai_id_provider_credentials_status":
        return Object.fromEntries(
          Object.keys(PROVIDER_CREDENTIAL_ENV).map((provider) => [
            provider,
            typeof providerCredentials[provider] === "string" && providerCredentials[provider].length > 0,
          ]),
        );
      case "ai_id_provider_credential_set": {
        const provider = String(args.provider ?? "") as RemoteProvider;
        const env = PROVIDER_CREDENTIAL_ENV[provider];
        const value = String(args.value ?? "").trim();
        if (!env) throw new Error("This provider does not accept an API key in AI-IDE yet.");
        if (!value || value.length > 4096 || /[\r\n\0]/.test(value)) throw new Error("Enter a valid API key.");
        providerCredentials[provider] = value;
        process.env[env] = value;
        await saveProviderCredentials(dataDir, providerCredentials);
        return null;
      }
      case "ai_id_provider_credential_delete": {
        const provider = String(args.provider ?? "") as RemoteProvider;
        const env = PROVIDER_CREDENTIAL_ENV[provider];
        if (!env) throw new Error("This provider does not accept an API key in AI-IDE yet.");
        delete providerCredentials[provider];
        delete process.env[env];
        await saveProviderCredentials(dataDir, providerCredentials);
        return null;
      }
    }

    if (command === "harness_kill_all") return null;

    if (
      command.startsWith("harness_resolve_") ||
      command === "harness_exec" ||
      command === "harness_update" ||
      command === "harness_latest_version" ||
      command === "harness_update_check_claim" ||
      command === "harness_free_port" ||
      command === "harness_http" ||
      command === "harness_sse_open" ||
      command === "harness_sse_close" ||
      command === "harness_write" ||
      command === "harness_kill" ||
      command.startsWith("pty_")
    ) {
      return host.backend.invoke(command, args);
    }
    if (command === "harness_read_text_file") {
      return host.backend.invoke(command, args);
    }
    if (command === "harness_spawn") {
      const provider = args.binaryProvider;
      if (!isRemoteProvider(provider)) throw new Error("Unsupported provider process");
      const expected = await host.backend.resolve(provider);
      if (args.command !== expected) throw new Error("Provider process does not match its resolved CLI");
      return host.backend.invoke(command, args);
    }

    if (HOST_WORKSPACE_DIRECT_COMMANDS.has(command)) {
      const translated = translateRemoteArgs(args);
      let machine = connections.machineForEnvironment(host.store.environmentId) ?? self;
      if (translated.environmentId) {
        const found = connections.machineForEnvironment(translated.environmentId);
        if (!found) throw new Error("This project’s machine isn’t connected on this server.");
        machine = found;
      }
      let githubToken: string | null = null;
      if (githubCredentialCommand(command) && githubCredentialTransportAllowed(machine)) {
        githubToken = await githubAuth.usableToken();
        if (githubToken && !(await supportsGithubRequestAuth(connections, machine)))
          throw new Error("Upgrade this machine's AI-IDE host to use browser GitHub sign-in.");
      }
      return connections.request(machine.id, "workspace.run", {
        command,
        args: githubToken
          ? { ...(translated.value as Record<string, unknown>), githubToken }
          : translated.value,
      });
    }

    throw new Error(`Unsupported web command: ${command}`);
  };

  const loginFailures = new Map<string, { count: number; resetAt: number }>();
  const loginKey = (request: IncomingMessage) => request.socket.remoteAddress ?? "unknown";
  const loginLimited = (key: string) => {
    const now = Date.now();
    const row = loginFailures.get(key);
    return !!row && row.count >= 8 && row.resetAt > now;
  };
  const loginFailed = (key: string) => {
    const now = Date.now();
    if (loginFailures.size > 1000) {
      for (const [entryKey, row] of loginFailures) if (row.resetAt <= now) loginFailures.delete(entryKey);
      if (loginFailures.size > 1000) loginFailures.clear();
    }
    const row = loginFailures.get(key);
    loginFailures.set(key, {
      count: row && row.resetAt > now ? row.count + 1 : 1,
      resetAt: now + 60_000,
    });
  };

  const server = createServer(
    { requestTimeout: 130_000, headersTimeout: 10_000, maxHeaderSize: 8192 },
    async (request, response) => {
      try {
        // Cross-origin pairing: a statically hosted client reaches this
        // machine directly with a bearer key. Reflect the origin without
        // credentials — cookies stay same-origin, and mutations still
        // require the custom header, so no cross-site simple request can
        // ever mutate state.
        const origin = request.headers.origin;
        if (origin && request.url?.startsWith("/web/")) {
          response.setHeader("Access-Control-Allow-Origin", origin);
          response.setHeader("Vary", "Origin");
          response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-AI-ID-Request");
          response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
          if (request.method === "OPTIONS") {
            response.writeHead(204);
            response.end();
            return;
          }
        }
        response.setHeader("X-Frame-Options", "DENY");
        const url = new URL(request.url ?? "/", "http://local");
        if (url.pathname === "/login") {
          login(response, url.searchParams.has("bad"));
          return;
        }
        if (url.pathname === "/web/login-local" && request.method === "POST") {
          const trustedProxy = process.env.AI_ID_TRUSTED_TLS_PROXY === "1";
          const enabled = process.env.AI_ID_DISABLE_LOCAL_LOGIN !== "1";
          if (!enabled || trustedProxy || !loopbackSocketAddress(request.socket.remoteAddress) || !loopbackHostHeader(request.headers.host)) {
            sendJson(response, 403, { error: "Local sign-in is unavailable" });
            return;
          }
          response.writeHead(204, {
            "Set-Cookie": `${COOKIE}=${encodeURIComponent(access.token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${secureCookies || requestIsHttps(request) ? "; Secure" : ""}`,
            "Cache-Control": "no-store",
          });
          response.end();
          return;
        }
        if (url.pathname === "/web/pair/proof" && request.method === "POST") {
          // Loopback operators prove the listener is the genuine server
          // before sending it the root key: anything squatting the port
          // cannot answer an HMAC keyed with a secret it does not hold.
          if (!loopbackHostHeader(request.headers.host)) {
            sendJson(response, 403, { error: "Loopback operators only" });
            return;
          }
          const input = await readBody(request).catch(() => ({}));
          const challenge = typeof input.challenge === "string" ? input.challenge : "";
          if (!challenge || challenge.length > 512) {
            sendJson(response, 400, { error: "Challenge required" });
            return;
          }
          const proof = createHmac("sha256", access.token).update(challenge).digest("hex");
          sendJson(response, 200, { proof });
          return;
        }
        if (url.pathname === "/web/pair/mint" && request.method === "POST") {
          // Fresh pairing links mint only for the server operator dialing
          // this machine's own loopback address — tunnel connections share
          // loopback sockets, so the Host header is what proves server-local.
          if (
            !loopbackHostHeader(request.headers.host) ||
            !sameSecret(request.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? "", access.token)
          ) {
            sendJson(response, 403, { error: "Pairing links can only be minted on this machine" });
            return;
          }
          pairing = await mintPairingSecret(dataDir);
          sendJson(response, 200, { secret: pairing.secret, expiresInMs: PAIRING_SECRET_TTL_MS });
          return;
        }
        if (url.pathname === "/web/pair/redeem" && request.method === "POST") {
          if (request.headers["x-ai-id-request"] !== "1") {
            sendJson(response, 403, { error: "Unsupported request origin" });
            return;
          }
          const key = loginKey(request);
          const input = await readBody(request).catch(() => ({}));
          const secret = typeof input.secret === "string" ? input.secret : "";
          // The pairing secret redeems only here — never as a general
          // credential — into a device token, exactly once, inside its
          // twelve-minute window. Correct secrets validate before throttling
          // is even consulted: tunnels share one loopback peer address, so
          // counting first would let strangers lock out the real operator.
          // AI_ID_SHARE_SECRET is the operator's deliberate multi-use share
          // credential: every friend holding it enrolls, so it never expires
          // inside the boot and is never consumed. Honest rotation semantics:
          // rewriting the share-secret file stops NEW enrollments only —
          // devices already enrolled stay valid until their month expiry.
          // Locking out existing friends means deleting device-token-digests
          // (which signs out the operator too) — the all-devices revocation
          // endpoint is the designed upgrade, tracked post-meeting.
          const shareSecret = bootShareSecret;
          const shareValid = shareSecret.length >= 16 && sameSecret(secret, shareSecret);
          const valid =
            !!secret &&
            (shareValid ||
              (!pairing.redeemed &&
                pairing.expiresAt > Date.now() &&
                sameSecret(secret, pairing.secret)));
          if (!valid) {
            if (loginLimited(key)) {
              sendJson(response, 429, { error: "Too many attempts" });
              return;
            }
            loginFailed(key);
            sendJson(response, 401, { error: "Pairing failed" });
            return;
          }
          if (!shareValid) pairing.redeemed = true;
          // One-time means one-time across restarts too: the spent digest
          // (never the secret) is durable, so a screenshotted link or copied
          // passphrase cannot enroll again after the server reboots.
          // Mint-time ledgering already made this one-boot-only material;
          // redemption only flips the in-memory flag for this boot.
          const deviceToken = randomBytes(24).toString("base64url");
          deviceTokens.set(deviceTokenDigest(deviceToken), { createdAt: Date.now() });
          try {
            await persistDeviceTokens();
          } catch {
            // A credential sold as restart-durable but never written is worse
            // than a failed redemption the operator simply retries.
            deviceTokens.delete(deviceTokenDigest(deviceToken));
            sendJson(response, 500, { error: "Device credential ledger unavailable" });
            return;
          }
          sendJson(response, 200, { deviceToken });
          return;
        }
        if (url.pathname === "/web/login" && request.method === "POST") {
          const key = loginKey(request);
          const body = await readBody(request).catch(() => ({}));
          // Correct credentials validate before throttling is consulted:
          // tunneled Internet clients share one loopback peer address, so
          // counting first would let strangers lock out the real operator.
          const credentialValid =
            typeof body.token === "string" &&
            (deviceTokens.has(deviceTokenDigest(body.token)) ||
              // The root key signs in only on this machine itself; on a
              // public tunnel only device credentials belong.
              (loopbackHostHeader(request.headers.host) && sameSecret(body.token, access.token)));
          if (!credentialValid && loginLimited(key)) {
            sendJson(response, 429, { error: "Too many sign-in attempts. Wait one minute and try again." });
            return;
          }
          if (credentialValid) {
            loginFailures.delete(key);
            response.writeHead(204, {
              "Set-Cookie": `${COOKIE}=${encodeURIComponent(body.token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${secureCookies || requestIsHttps(request) ? "; Secure" : ""}`,
              "Cache-Control": "no-store",
            });
            response.end();
          } else {
            loginFailed(key);
            sendJson(response, 401, { error: "Invalid access key" });
          }
          return;
        }
        // The login page's logo is its one external asset; everything else it
        // needs is inline, so only this file is readable before sign-in.
        const publicAsset = request.method === "GET" && url.pathname === "/monocode.png";
        if (!authorized(request) && !publicAsset) {
          if (request.method === "GET" && !url.pathname.startsWith("/web/")) {
            response.writeHead(302, { Location: `/login?next=${encodeURIComponent(url.pathname)}` });
            response.end();
          } else sendJson(response, 401, { error: "Sign in required" });
          return;
        }
        if (url.pathname === "/web/logout" && request.method === "POST") {
          // Signing out revokes the device credential itself, not merely the
          // browser cookie: a lost or retired device's bearer token dies here
          // instead of living on until restart or expiry. Every live event
          // stream closes with it — a revoked device must not keep listening;
          // valid devices mint a fresh ticket within a second, revoked ones
          // cannot.
          const presented =
            request.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? cookies(request).get(COOKIE) ?? "";
          let logoutDurable = true;
          if (presented && deviceTokens.delete(deviceTokenDigest(presented))) {
            // The in-memory delete stands either way — the credential is dead
            // this boot — but a lost write means a restart resurrects it, and
            // the caller must know instead of believing a durable revocation.
            logoutDurable = await persistDeviceTokens().then(() => true, () => false);
            closeEventClients();
          }
          response.writeHead(logoutDurable ? 204 : 500, {
            "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
          });
          response.end();
          return;
        }
        if (url.pathname === "/web/device/revoke" && request.method === "POST") {
          // Explicit revocation of any device token, authenticated by the
          // presenting credential or any valid one — retiring a lost phone
          // from the laptop that is still paired.
          const input = await readBody(request).catch(() => ({}));
          const target = typeof input.deviceToken === "string" ? input.deviceToken : "";
          let revokeDurable = true;
          if (target && deviceTokens.delete(deviceTokenDigest(target))) {
            revokeDurable = await persistDeviceTokens().then(() => true, () => false);
            closeEventClients();
          }
          response.writeHead(revokeDurable ? 204 : 500);
          response.end();
          return;
        }
        if (url.pathname === "/web/bootstrap") {
          sendJson(response, 200, { name: "AI-IDE", version, ...bootstrap });
          return;
        }
        if (url.pathname === "/web/events-ticket" && request.method === "POST") {
          if (request.headers["x-ai-id-request"] !== "1") {
            sendJson(response, 403, { error: "Unsupported request origin" });
            return;
          }
          sendJson(response, 200, { ticket: mintEventTicket(), expiresInMs: 30_000 });
          return;
        }
        if (url.pathname === "/web/events" && request.method === "GET") {
          response.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-store",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          });
          // Streaming proxies (including the tunnel edge) hold small writes
          // in their own buffers: the padding comment pushes the first flush
          // past typical proxy thresholds, and the heartbeat keeps later
          // bytes flowing instead of pooling behind an idle stream.
          response.write(`retry: 1000\n: ${"x".repeat(4096)}\n\n`);
          eventClients.add(response);
          const heartbeat = setInterval(() => {
            try {
              response.write(": keepalive\n\n");
            } catch {
              clearInterval(heartbeat);
              eventClients.delete(response);
            }
          }, 12_000);
          heartbeat.unref?.();
          request.on("close", () => {
            clearInterval(heartbeat);
            eventClients.delete(response);
          });
          return;
        }
        if (url.pathname === "/web/invoke-batch" && request.method === "POST") {
          if (request.headers["x-ai-id-request"] !== "1") {
            sendJson(response, 403, { error: "Unsupported request origin" });
            return;
          }
          const input = await readBody(request);
          if (!Array.isArray(input.requests) || input.requests.length > 32)
            throw new Error("Invalid web command batch");
          const batchRequests = input.requests as unknown[];
          const normalizedRequests = batchRequests.map((item: unknown) => {
            if (
              !item ||
              typeof item !== "object" ||
              Array.isArray(item) ||
              typeof (item as { command?: unknown }).command !== "string" ||
              (item as { command: string }).command.length > 160
            ) {
              return { error: "Invalid web command" } as const;
            }
            const command = (item as { command: string }).command;
            const args = (item as { args?: unknown }).args ?? {};
            if (!webBatchCommandAllowed(command, args))
              return { error: "This command cannot be batched" } as const;
            return { command, args } as const;
          });
          if (normalizedRequests.some((item) => "error" in item)) {
            sendJson(response, 200, {
              result: normalizedRequests.map((item) =>
                "error" in item ? { error: item.error } : { error: "Batch rejected before execution" }
              ),
            });
            return;
          }
          const results: Array<{ result?: unknown; error?: string }> = new Array(normalizedRequests.length);
          let nextRequest = 0;
          const workers = Array.from(
            { length: Math.min(8, normalizedRequests.length) },
            async () => {
              for (;;) {
                const index = nextRequest;
                nextRequest += 1;
                if (index >= normalizedRequests.length) return;
                const requestItem = normalizedRequests[index];
                if ("error" in requestItem) {
                  results[index] = { error: requestItem.error };
                  continue;
                }
                const { command } = requestItem;
                const args = requestItem.args;
                try {
                  const result = await invoke(
                    command,
                    typeof args === "object" && args !== null && !Array.isArray(args)
                      ? (args as Record<string, unknown>)
                      : {},
                  );
                  results[index] = { result: result ?? null };
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error);
                  if (!command.startsWith("harness_resolve_")) console.warn(`[invoke:${command}] ${message}`);
                  results[index] = { error: message };
                }
              }
            },
          );
          await Promise.all(workers);
          sendJsonCompressed(request, response, 200, { result: results });
          return;
        }
        if (url.pathname === "/web/invoke" && request.method === "POST") {
          if (request.headers["x-ai-id-request"] !== "1") {
            sendJson(response, 403, { error: "Unsupported request origin" });
            return;
          }
          const input = await readBody(request);
          if (typeof input.command !== "string" || input.command.length > 160)
            throw new Error("Invalid web command");
          try {
            const result = await invoke(input.command, input.args ?? {});
            const size = JSON.stringify(result ?? null).length;
            if (size > 64 * 1024) {
              const remoteArgs = input.args as { method?: unknown } | undefined;
              const method = input.command === "remote_request" ? `:${String(remoteArgs?.method ?? "")}` : "";
              console.warn(`[invoke:${input.command}${method}] large response: ${size} bytes`);
            }
            sendJsonCompressed(request, response, 200, { result: result ?? null });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!input.command.startsWith("harness_resolve_")) console.warn(`[invoke:${input.command}] ${message}`);
            sendJson(response, 400, { error: message });
          }
          return;
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          response.writeHead(405).end();
          return;
        }
        const cookieToken = cookies(request).get(COOKIE) ?? "";
        await serveStatic(request, response, distDir, bootstrap, cookieToken.length > 0 && isDeviceToken(cookieToken));
      } catch (error) {
        if (!response.headersSent)
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        else response.destroy();
      }
    },
  );
  server.keepAliveTimeout = 65_000;

  const port = requestedPort;
  const bind = requestedBind;
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.on("upgrade", (request, socket, head) => {
      void (async () => {
        try {
          const upgradeUrl = new URL(request.url ?? "/", "http://localhost");
          if (upgradeUrl.pathname !== "/web/events-ws") {
            socket.destroy();
            return;
          }
          const ticket = upgradeUrl.searchParams.get("ticket") ?? "";
          if (!ticket || !redeemEventTicket(ticket)) {
            socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
            socket.destroy();
            return;
          }
          const wss = wsServer ?? new WebSocketServer({ noServer: true });
          wsServer = wss;
          wss.handleUpgrade(request, socket, head, (ws) => {
            const client = {
              send: (data: string) => ws.send(data),
              close: () => ws.close(),
              get bufferedAmount() {
                return ws.bufferedAmount;
              },
            };
            wsClients.add(client);
            ws.on("close", () => wsClients.delete(client));
            ws.on("error", () => wsClients.delete(client));
          });
        } catch (error) {
          if (process.env.AI_ID_DEBUG_WS) console.error("upgrade failed:", error);
          socket.destroy();
        }
      })();
    });
    server.listen(port, bind, resolvePromise);
  });

  const close = async () => {
    await connections.close();
    server.close();
    server.closeAllConnections();
    await host.close();
  };
  process.once("SIGTERM", () => void close().finally(() => process.exit(0)));
  process.once("SIGINT", () => void close().finally(() => process.exit(0)));

  const shownHost = bind === "0.0.0.0" || bind === "::" ? "127.0.0.1" : bind;
  const bound = server.address();
  const actualPort = typeof bound === "object" && bound ? bound.port : port;
  console.log(`AI-IDE ${version} listening on http://${shownHost}:${actualPort}`);
  console.log(`Providers: available through the embedded host`);
  if (access.generated) {
    console.log(`Access key: ${access.token}`);
    console.log(`The same key is stored privately in ${join(dataDir, "access-token")}`);
  }
  return { server, close, port: actualPort, host: bind, dataDir, accessToken: access.token };
}

const entry = process.argv[1] ? resolve(process.argv[1]) : "";
if (entry && fileURLToPath(import.meta.url) === entry) {
  void startWebServer().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
