import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { version } from "../package.json";
import { HostPackages } from "./host-packages";

const directories: string[] = [];
const jobs: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (jobs.length) await jobs.pop()!.close();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

const targets = [
  "linux-x64",
  "linux-arm64",
  "darwin-x64",
  "darwin-arm64",
  "win32-x64",
  "win32-arm64",
] as const;

async function fixture(corruptTarget?: string, manifestVersion = version) {
  const directory = await mkdtemp(join(tmpdir(), "ai-id-host-packages-"));
  directories.push(directory);
  const bytes = randomBytes(4096);
  const artifacts = Object.fromEntries(targets.map((target) => {
    const file = `monocode-host-${target}.${target.startsWith("win32-") ? "zip" : "tar.gz"}`;
    const content = corruptTarget === target ? randomBytes(4096) : bytes;
    return [target, { file, content, sha256: createHash("sha256").update(content).digest("hex") }];
  }));
  for (const artifact of Object.values(artifacts)) await writeFile(join(directory, artifact.file), artifact.content);
  if (corruptTarget) {
    const artifact = artifacts[corruptTarget as keyof typeof artifacts];
    artifact.sha256 = "0".repeat(64);
  }
  await writeFile(join(directory, "host-packages.json"), JSON.stringify({
    version: manifestVersion,
    nodeVersion: "test",
    artifacts: Object.fromEntries(Object.entries(artifacts).map(([target, artifact]) => [
      target,
      { file: artifact.file, sha256: artifact.sha256 },
    ])),
  }));
  return { directory, artifacts, bytes };
}

it("serves exact verified manifest artifacts and checksums through its nonce path", async () => {
  const { directory, artifacts, bytes } = await fixture();
  const packages = await HostPackages.load(directory);
  const job = await packages!.startJobServer();
  jobs.push(job);
  const file = artifacts["linux-x64"].file;
  const base = `http://127.0.0.1:${job.port}/pkg/${job.nonce}`;
  const artifact = await fetch(`${base}/${file}`);
  expect(artifact.status).toBe(200);
  expect(Buffer.from(await artifact.arrayBuffer())).toEqual(Buffer.from(bytes));
  const checksum = await fetch(`${base}/${file}.sha256`);
  expect(await checksum.text()).toBe(`${artifacts["linux-x64"].sha256}  ${file}\n`);
  expect((await fetch(`http://127.0.0.1:${job.port}/pkg/${job.nonce}/../${file}`)).status).toBe(404);
});

it("verifies artifact bytes against the manifest before serving", async () => {
  const { directory, artifacts } = await fixture("linux-x64");
  const packages = await HostPackages.load(directory);
  const job = await packages!.startJobServer();
  jobs.push(job);
  const response = await fetch(`http://127.0.0.1:${job.port}/pkg/${job.nonce}/${artifacts["linux-x64"].file}`);
  expect(response.status).toBe(500);
  expect(await response.text()).toContain("checksum mismatch");
});

it("reloads host package checksums when artifacts are replaced under a running server", async () => {
  const first = await fixture();
  const packages = await HostPackages.load(first.directory);
  expect(packages?.checksum("linux-x64")).toBe(first.artifacts["linux-x64"].sha256);
  let job = await packages!.startJobServer();
  await job.close();

  const replacement = randomBytes(4096);
  const file = first.artifacts["linux-x64"].file;
  await writeFile(join(first.directory, file), replacement);
  const sha256 = createHash("sha256").update(replacement).digest("hex");
  const manifest = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(join(first.directory, "host-packages.json"), "utf8")));
  manifest.artifacts["linux-x64"].sha256 = sha256;
  await writeFile(join(first.directory, "host-packages.json"), JSON.stringify(manifest));

  job = await packages!.startJobServer();
  jobs.push(job);
  expect(packages?.checksum("linux-x64")).toBe(sha256);
});

it("rejects a manifest from another AI-IDE version", async () => {
  const { directory } = await fixture(undefined, "different");
  await expect(HostPackages.load(directory)).rejects.toThrow("does not match");
});

it("rejects a partial manifest before SSH silently falls back to a stale host", async () => {
  const { directory } = await fixture();
  const manifest = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(join(directory, "host-packages.json"), "utf8")));
  delete manifest.artifacts["linux-arm64"];
  await writeFile(join(directory, "host-packages.json"), JSON.stringify(manifest));
  await expect(HostPackages.load(directory)).rejects.toThrow("missing linux-arm64");
});
