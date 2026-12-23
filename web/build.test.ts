import { expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("packages a startable web server with the provider guard as a sibling", async () => {
  execFileSync(process.execPath, ["web/build.mjs"], { stdio: "pipe" });
  expect(readFileSync("build/web/provider-guard.mjs", "utf8"))
    .toBe(readFileSync("host/provider-guard.mjs", "utf8"));
  expect(readFileSync("build/web/ai-id-server.mjs", "utf8")).toContain("createRequire");
  const directory = mkdtempSync(join(tmpdir(), "ai-id-web-smoke-"));
  const child = spawn(process.execPath, ["build/web/ai-id-server.mjs"], {
    env: {
      ...process.env,
      AI_ID_ACCESS_TOKEN: "123456789012345678901234",
      AI_ID_DATA_DIR: join(directory, "data"),
      AI_ID_DIST_DIR: join(directory, "dist"),
      AI_ID_PORT: "0",
      AI_ID_HOST: "127.0.0.1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (errors += chunk));
  try {
    await expect(new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`web server did not start: ${errors}`)), 10_000);
      child.stdout.on("data", () => {
        if (/AI-IDE .* listening on http:\/\/127\.0\.0\.1:\d+/.test(output)) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`web server exited early with ${code}: ${errors}`));
      });
    })).resolves.toBeUndefined();
  } finally {
    child.kill();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);
