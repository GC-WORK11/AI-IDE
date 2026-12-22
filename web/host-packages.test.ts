import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { HostPackages } from "./host-packages";

let directory = "";

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = "";
});

async function writePackage(contents: string) {
  const file = "monocode-host-linux-x64.tar.gz";
  await writeFile(join(directory, file), contents);
  const sha256 = createHash("sha256").update(contents).digest("hex");
  await writeFile(join(directory, "host-packages.json"), JSON.stringify({
    version: "test",
    nodeVersion: "test",
    artifacts: { "linux-x64": { file, sha256 } },
  }));
  return sha256;
}

it("reloads host package checksums when artifacts are replaced under a running server", async () => {
  directory = await mkdtemp(join(tmpdir(), "ai-id-host-packages-"));
  const first = await writePackage("first");
  const packages = await HostPackages.load(directory);
  expect(packages?.checksum("linux-x64")).toBe(first);
  let job = await packages!.startJobServer();
  await job.close();

  const second = await writePackage("second");
  job = await packages!.startJobServer();
  await job.close();
  expect(packages?.checksum("linux-x64")).toBe(second);
});
