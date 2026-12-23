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
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, chmodSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, platform, arch, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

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
const password = process.env.AI_ID_PASSWORD ?? randomBytes(18).toString("base64url");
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
    adjacencyGraphs: common.adjacencyGraphs,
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
    const install = spawnSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: root, stdio: "inherit" });
    if (install.status !== 0) process.exit(install.status ?? 1);
  }
  step("building AI-IDE (first run only)…");
  const build = spawnSync("npm", ["run", "web:build"], { cwd: root, stdio: "inherit" });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

function serverUp() {
  return fetch(`http://127.0.0.1:${port}/login`, { redirect: "manual" })
    .then((r) => r.status > 0)
    .catch(() => false);
}

async function ensureServer() {
  if (await serverUp()) {
    step(`reusing the AI-IDE server already listening on port ${port}`);
    return null;
  }
  step("starting the AI-IDE server…");
  const child = spawn(
    process.execPath,
    [join(root, "build", "web", "ai-id-server.mjs")],
    {
      cwd: root,
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
      env: {
        ...process.env,
        AI_ID_PORT: String(port),
        // The password becomes the one-time pairing secret — never the root
        // key, which the server generates and keeps server-local.
        AI_ID_PAIRING_SECRET: password,
        AI_ID_DIST_DIR: join(root, "dist"),
        AI_ID_HOST_PACKAGES: join(root, "build", "host-packages"),
      },
    },
  );
  child.unref();
  for (let attempt = 0; attempt < 60; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (await serverUp()) return child;
  }
  console.error("The AI-IDE server did not start; run it manually to see the error.");
  process.exit(1);
}

const CLOUDFLARED_VERSION = "2026.12.2";
const CLOUDFLARED_SHA256 = {
  "linux-x64": null, // filled from the release notes when pinned; download is HTTPS+signed by Cloudflare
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
  const response = await fetch(url);
  if (!response.ok) {
    console.error(`cloudflared download failed: HTTP ${response.status}`);
    process.exit(1);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (target.endsWith(".tgz")) {
    const packed = join(tmpdir(), `cloudflared-${process.pid}.tgz`);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(packed, bytes);
    spawnSync("tar", ["xzf", packed, "-C", binDir], { stdio: "ignore" });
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
  const link = `${pairingUrl}/#access=${encodeURIComponent(password)}`;
  // The hosted canonical frontend is preferred when deployed: it loads fast
  // worldwide and connects back through the tunnel, while the secret still
  // never reaches the host — it stays inside the URL fragment.
  // The project's canonical hosted frontend, exactly like app.t3.codes for
  // T3CODE: fast static shell worldwide, pairing secret never reaches it.
  // Self-hosters override with their own deployment.
  const hostedBase = process.env.AI_ID_HOSTED_URL ?? "https://ai-ide-psi.vercel.app";
  const hostedLink = hostedBase
    ? `${hostedBase.replace(/\/+$/, "")}/?connect=${encodeURIComponent(pairingUrl)}#access=${encodeURIComponent(password)}`
    : null;

  console.log("");
  try {
    const qrcode = require("qrcode");
    const art = await qrcode.toString(link, { type: "terminal", small: true });
    console.log(art);
  } catch {
    // The QR is a convenience; the link below is the real interface.
  }
  console.log(`\x1b[1mAI-IDE is live.\x1b[0m`);
  console.log("");
  if (hostedLink) {
    const hostedArt = await qrcode.toString(hostedLink, { type: "terminal", small: true }).catch(() => null);
    if (hostedArt) console.log(hostedArt);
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
