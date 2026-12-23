#!/usr/bin/env node
/** AI-IDE zero-setup onboarding.
 *
 * One command after cloning: starts the AI-IDE server on this machine,
 * opens a secure public tunnel to it, and prints a QR code + pairing link.
 * Opening the link on any phone or laptop signs in automatically — the
 * access key travels in the URL fragment, which browsers never send to
 * servers, so it cannot leak into proxy or access logs.
 *
 *   node scripts/ai-ide-connect.mjs [--password <secret>] [--port 3773]
 *
 * The password is yours to choose; without one a strong random key is
 * generated and printed once. Nothing but the tunnel endpoint leaves this
 * machine.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, chmodSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, platform, arch, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// .cmd shims on Windows need the explicit extension to spawn reliably.
const npmCommand = platform() === "win32" ? "npm.cmd" : "npm";
// The server must open in the directory the operator stood in, not the
// AI-IDE install tree — otherwise first pairing lands on our own source.
const invocationCwd = process.cwd();
const shareMode = process.argv.includes("--share") || !!process.env.AI_ID_SHARE_SECRET;
const shareSecret = process.env.AI_ID_SHARE_SECRET ??
  (shareMode ? randomBytes(18).toString("base64url") : null);
if (shareSecret) {
  // File-based, matching the server's own read: every launcher path — this
  // connect run, a watchdog resurrection, a manual restart — serves the same
  // enrollments instead of diverging on who had which environment.
  try {
    mkdirSync(join(homedir(), ".ai-id"), { recursive: true, mode: 0o700 });
    writeFileSync(join(homedir(), ".ai-id", "share-secret"), shareSecret + "\n", { mode: 0o600 });
  } catch {
    console.error("warning: could not persist ~/.ai-id/share-secret — restarts may lose share mode");
  }
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : null;
};
const has = (name) => args.includes(`--${name}`);

const port = Number(flag("port") ?? process.env.AI_ID_PORT ?? 3773);
if (flag("password") !== null) {
  console.error("Pass the password as AI_ID_PASSWORD instead — command line arguments are visible to every process on this machine and land in shell history.");
  process.exit(1);
}
let password = process.env.AI_ID_PASSWORD ?? randomBytes(18).toString("base64url");
// Internet-exposed pairing needs real entropy, not memorable strings: a weak
// key on a public tunnel is one casual guess away from a full shell on this
// machine. Length alone is not entropy — "passwordpassword" passes a length
// check and falls to a rule-based guess in seconds — so estimate the search
// space from character classes and reject repeated/sequential structure.
// Local development can override explicitly.
async function weakForTunnel(value) {
  // zxcvbn models real-world guessing (dictionaries, keyboard walks, dates,
  // repeats, l33t) rather than character classes: score 4 is the strongest
  // bucket and what a public tunnel deserves; score 3 passes with length.
  const { ZxcvbnFactory } = await import("@zxcvbn-ts/core");
  const common = await import("@zxcvbn-ts/language-common");
  const estimator = new ZxcvbnFactory({
    graphs: common.adjacencyGraphs,
    dictionary: common.dictionary,
  });
  const result = await estimator.checkAsync(value);
  if (result.score >= 4) return false;
  if (result.score >= 3 && value.length >= 16) return false;
  return true;
}
if (
  process.env.AI_ID_PASSWORD &&
  process.env.AI_ID_UNSAFE_WEAK_PASSWORD !== "1" &&
  (await weakForTunnel(password))
) {
  console.error("That password is too guessable for a machine reachable from the internet.");
  console.error("Use a stronger passphrase, omit AI_ID_PASSWORD for a generated key,");
  console.error("or set AI_ID_UNSAFE_WEAK_PASSWORD=1 for local-only development.");
  process.exit(1);
}
if (password.length < 12) {
  console.error("AI-IDE access keys must be at least 12 characters.");
  process.exit(1);
}

const require = createRequire(import.meta.url);

function step(message) {
  process.stdout.write(`\x1b[2m${message}\x1b[0m\n`);
}

function ensureBuilt() {
  const distOk = existsSync(join(root, "dist", "index.html"));
  const serverOk = existsSync(join(root, "build", "web", "ai-id-server.mjs"));
  if (distOk && serverOk) return;
  if (!existsSync(join(root, "node_modules"))) {
    step("installing dependencies (first run only)…");
    const install = spawnSync(npmCommand, ["install", "--no-audit", "--no-fund"], { cwd: root, stdio: "inherit" });
    if (install.status !== 0) process.exit(install.status ?? 1);
  }
  step("building AI-IDE (first run only)…");
  const build = spawnSync(npmCommand, ["run", "web:build"], { cwd: root, stdio: "inherit" });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

function serverUp() {
  return fetch(`http://127.0.0.1:${port}/login`, { redirect: "manual" })
    .then((r) => r.status > 0)
    .catch(() => false);
}

function effectiveDataDir() {
  return process.env.AI_ID_DATA_DIR ?? join(homedir(), ".ai-id");
}

async function mintThroughRunningServer() {
  // A server already listening never saw this run's password: injecting it is
  // impossible by design (pairing secrets are one-time and server-held), so the
  // only valid move is to ask the server itself to mint a fresh one. The root
  // key that authorizes this never leaves the data directory — loopback only.
  try {
    const keyPath = join(effectiveDataDir(), "access-token");
    if (!existsSync(keyPath)) return null;
    // An explicit env override IS the server's root key even when the file
    // holds a different generated one — prefer it or proof/mint fails against
    // a perfectly healthy server.
    const rootKey = process.env.AI_ID_ACCESS_TOKEN ?? readFileSync(keyPath, "utf8").trim();
    if (!rootKey) return null;
    // Mutual proof before the root key crosses the wire: anything squatting
    // the loopback port cannot answer an HMAC keyed with the root it does
    // not hold, so a port race cannot harvest the machine-wide credential.
    const challenge = randomBytes(18).toString("base64url");
    const expected = createHmac("sha256", rootKey).update(challenge).digest("hex");
    const proofResponse = await fetch(`http://127.0.0.1:${port}/web/pair/proof`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge }),
    });
    if (!proofResponse.ok) return null;
    const proofBody = await proofResponse.json();
    if (typeof proofBody.proof !== "string" || proofBody.proof !== expected) return null;
    const response = await fetch(`http://127.0.0.1:${port}/web/pair/mint`, {
      method: "POST",
      headers: { authorization: `Bearer ${rootKey}`, "content-type": "application/json" },
    });
    if (!response.ok) return null;
    const body = await response.json();
    return typeof body.secret === "string" && body.secret ? body.secret : null;
  } catch {
    return null;
  }
}

async function ensureServer() {
  if (await serverUp()) {
    step(`reusing the AI-IDE server already listening on port ${port}`);
    if (shareSecret) {
      // The running server was started without this share secret — env never
      // reaches an already-running process — so every printed share link
      // would be dead on arrival for every friend.
      console.error("An AI-IDE server is already running WITHOUT this share credential.");
      console.error("Stop it first (pkill -f ai-id-server) and re-run with --share, or share its own printed link.");
      process.exit(1);
    }
    const minted = await mintThroughRunningServer();
    if (minted) {
      password = minted;
      return null;
    }
    console.error("An AI-IDE server is already running, but its pairing key could not be minted.");
    console.error("Stop the running server (or check ~/.ai-id/access-token permissions) and retry.");
    process.exit(1);
  }
  step("starting the AI-IDE server…");
  const child = spawn(
    process.execPath,
    [join(root, "build", "web", "ai-id-server.mjs")],
    {
      cwd: invocationCwd,
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
      env: {
        ...process.env,
        AI_ID_PORT: String(port),
        // The password becomes the one-time pairing secret — never the root
        // key, which the server generates and keeps server-local.
        AI_ID_PAIRING_SECRET: password,
        // An operator-provided share secret makes every printed link multi-use:
        // every friend enrolls from the same QR instead of the first scan
        // consuming the only enrollment.
        ...(shareSecret ? { AI_ID_SHARE_SECRET: shareSecret } : {}),
        // Same-origin pairing authenticates with a cookie; without Secure it
        // rides the plaintext first-hop before the edge redirect.
        AI_ID_SECURE_COOKIES: "1",
        AI_ID_DIST_DIR: join(root, "dist"),
        AI_ID_HOST_PACKAGES: join(root, "build", "host-packages"),
      },
    },
  );
  child.unref();
  for (let attempt = 0; attempt < 60; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (await serverUp()) {
      // The startup secret is one-boot-only: on any later run with the same
      // operator-chosen password the server mints it dead on arrival, and a
      // printed dead link is the worst failure mode. Mint fresh randomness
      // through the running server in every path — that is always what the
      // printed link carries. When the very first boot's startup secret is
      // still live, the mint replaces it server-side — the server carries
      // one current pairing object, so only the minted secret is valid.
      const minted = await mintThroughRunningServer();
      if (!minted) {
        console.error("The server started, but a fresh pairing secret could not be minted through it.");
        console.error("Refusing to print a link whose credential may already be spent. Check the server log and retry.");
        process.exit(1);
      }
      password = minted;
      return child;
    }
  }
  console.error("The AI-IDE server did not start; run it manually to see the error.");
  process.exit(1);
}

const CLOUDFLARED_VERSION = "2026.12.2";
const CLOUDFLARED_SHA256 = {
  // Verified against the official cloudflared 2026.12.2 release artifacts.
  "linux-x64": "758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2",
  "linux-arm64": "4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947",
  "darwin-x64": "f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97",
  "darwin-arm64": "9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3",
  "win32-x64": "6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264",
};

function cloudflaredTarget() {
  const os = platform();
  const cpu = arch();
  if (os === "linux" && cpu === "x64") return "cloudflared-linux-amd64";
  if (os === "linux" && cpu === "arm64") return "cloudflared-linux-arm64";
  if (os === "darwin" && cpu === "x64") return "cloudflared-darwin-amd64.tgz";
  if (os === "darwin" && cpu === "arm64") return "cloudflared-darwin-arm64.tgz";
  if (os === "win32" && cpu === "x64") return "cloudflared-windows-amd64.exe";
  return null;
}

async function ensureCloudflared() {
  const target = cloudflaredTarget();
  if (!target) {
    console.error(`No prebuilt cloudflared for ${platform()}-${arch()}; install it manually and put it on PATH.`);
    process.exit(1);
  }
  const binDir = join(homedir(), ".ai-ide", "bin");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const binary = join(binDir, platform() === "win32" ? "cloudflared.exe" : "cloudflared");
  if (existsSync(binary)) return binary;
  const onPath = spawnSync(platform() === "win32" ? "where" : "which", ["cloudflared"], { encoding: "utf8" });
  if (onPath.status === 0 && onPath.stdout.trim()) return onPath.stdout.trim().split("\n")[0];
  step("downloading cloudflared for the secure tunnel (first run only)…");
  const url = `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/${target}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) {
    console.error(`cloudflared download failed: HTTP ${response.status}`);
    process.exit(1);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const expected = CLOUDFLARED_SHA256[`${platform()}-${arch()}`];
  if (!expected) {
    console.error(`No pinned checksum for cloudflared on ${platform()}-${arch()}; refusing to auto-download.`);
    console.error("Install cloudflared manually from https://github.com/cloudflare/cloudflared/releases");
    process.exit(1);
  }
  const { createHash } = await import("node:crypto");
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) {
    console.error(`cloudflared checksum mismatch: got ${actual}, want ${expected}. Refusing to run it.`);
    process.exit(1);
  }
  if (target.endsWith(".tgz")) {
    // Never write to predictable shared-tmp paths: a precreated symlink there
    // would redirect the write. Fresh mkdtemp inside the 0700 bin directory.
    const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
    const scratch = mkdtempSync(join(binDir, "dl-"));
    const packed = join(scratch, "cloudflared.tgz");
    writeFileSync(packed, bytes);
    spawnSync("tar", ["xzf", packed, "-C", binDir], { stdio: "ignore" });
    rmSync(scratch, { recursive: true, force: true });
  } else {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(binary, bytes);
  }
  chmodSync(binary, 0o700);
  return binary;
}

async function openTunnel(binary) {
  step("opening the secure tunnel…");
  const child = spawn(binary, ["tunnel", "--url", `http://127.0.0.1:${port}`, "--no-autoupdate"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buffer = "";
  const url = await new Promise((resolve, reject) => {
    const scan = (chunk) => {
      buffer += chunk.toString();
      const match = buffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (match) resolve(match[0]);
    };
    child.stdout.on("data", scan);
    child.stderr.on("data", scan);
    child.on("exit", () => reject(new Error("cloudflared exited before the tunnel opened")));
    setTimeout(() => reject(new Error("timed out waiting for the tunnel")), 30_000);
  });
  return { child, url };
}

async function main() {
  ensureBuilt();
  await ensureServer();
  let pairingUrl = `http://127.0.0.1:${port}`;
  let tunnel = null;
  if (!has("no-tunnel")) {
    try {
      const binary = await ensureCloudflared();
      tunnel = await openTunnel(binary);
      pairingUrl = tunnel.url;
    } catch (error) {
      step(`tunnel unavailable (${error.message}); falling back to the local address`);
    }
  }
  if (tunnel) {
    step("waiting for the tunnel edge to propagate…");
    const host = new URL(pairingUrl).host;
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        const probe = await fetch(`https://${host}/login`, { redirect: "manual", signal: AbortSignal.timeout(4_000) });
        // Cloudflare answers 530/1033 for a tunnel whose edge has not
        // propagated yet — any 5xx is still a dead edge, only a real
        // backend response means the scan will land on the app.
        if (probe.status > 0 && probe.status < 500) {
          ready = true;
          break;
        }
      } catch {
        // edge not answering yet
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    if (!ready) step("the tunnel is slow to propagate; the link may need a retry in a few seconds");
  }
  const printable = shareSecret ?? password;
  const link = `${pairingUrl}/#access=${encodeURIComponent(printable)}`;
  // The primary link is same-origin: the machine server itself serves the
  // shell, so the client and server can never skew — a hosted shell that
  // lags the server build has repeatedly shipped stale pairing logic to
  // fresh users. AI_ID_HOSTED_URL remains as an explicit opt-in for a
  // fast worldwide static shell whose operator keeps it in lockstep.
  const hostedBase = process.env.AI_ID_HOSTED_URL ?? null;
  const hostedLink = hostedBase
    ? `${hostedBase.replace(/\/+$/, "")}/?connect=${encodeURIComponent(pairingUrl)}#access=${encodeURIComponent(printable)}`
    : null;

  console.log("");
  let qrcode = null;
  try {
    // This file is an ES module: bare `require` is undefined here, which used
    // to silently kill the scan-first pairing path on every run.
    qrcode = (await import("qrcode")).default ?? (await import("qrcode"));
  } catch {
    // The QR is a convenience; the links below are the real interface.
  }
  const shown = link;
  if (qrcode) {
    const art = await qrcode.toString(shown, { type: "terminal", small: true }).catch(() => null);
    if (art) console.log(art);
  }
  console.log(`\x1b[1mAI-IDE is live.\x1b[0m`);
  console.log("");
  if (hostedLink) {
    console.log(`  Open or scan:  \x1b[36m${hostedLink}\x1b[0m`);
    console.log(`  Direct link:   ${link}`);
  } else {
    console.log(`  Open or scan:  \x1b[36m${link}\x1b[0m`);
  }
  console.log(`  Access key:    \x1b[1m${password}\x1b[0m`);
  console.log("");
  console.log("The link signs in automatically — the key stays inside the URL");
  console.log("fragment, which browsers never send to any server or log.");
  console.log("Keep this command running; Ctrl+C closes the tunnel.");
  console.log("");

  const stop = () => {
    tunnel?.child.kill("SIGTERM");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise(() => undefined);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
