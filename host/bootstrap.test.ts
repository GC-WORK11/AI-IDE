import { afterEach, expect, it } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  existsSync,
} from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { version } from "../package.json";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
function fixture(badChecksum = false, embeddedChecksum = false) {
  const dir = mkdtempSync(join(tmpdir(), "monocode-bootstrap-"));
  directories.push(dir);
  const base = join(dir, "host with spaces ' and $data");
  const bin = join(dir, "tools");
  mkdirSync(bin);
  const makeArchive = (name: string, output: string, connectionFails = false) => {
    const source = join(dir, name);
    mkdirSync(source);
    writeFileSync(join(source, "variant"), `${name}\n`);
    writeFileSync(
      join(source, "monocode-host"),
      `#!/bin/sh\ncase "$1" in\n--version) printf '%s\\n' ${quote(version)} ;;\nservice) printf 'service %s\\n' "$2" >> "$MONOCODE_TEST_EVENTS" ;;\nconnection-info) ${connectionFails ? "exit 1" : `printf '{"port":3774,"pid":123}\\n'`} ;;\n*) exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    const target = join(dir, output);
    execFileSync("tar", ["-czf", target, "-C", source, "."]);
    return target;
  };
  const goodPackage = makeArchive("source", "good.tar.gz");
  const driftPackage = makeArchive("source-drift", "drift.tar.gz");
  const brokenPackage = makeArchive("source-broken", "broken.tar.gz", true);
  const archive = join(dir, "host.tar.gz");
  const checksumPath = join(dir, "checksum");
  const useArchive = (packagePath: string) => {
    writeFileSync(archive, readFileSync(packagePath));
    writeFileSync(
      checksumPath,
      `${createHash("sha256").update(readFileSync(packagePath)).digest("hex")}  package.tar.gz\n`,
    );
  };
  useArchive(goodPackage);
  if (badChecksum)
    writeFileSync(checksumPath, `${"0".repeat(64)}  package.tar.gz\n`);
  // A local download fixture: run the real installer shell, without network or
  // a user service. Never change the test runner's HOME or installed services.
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh\nfor arg do previous="$last"; last="$arg"; done\ncase "$previous" in -o) ;; *) exit 1 ;; esac\ncase "$last" in */checksum) cp "$MONOCODE_TEST_CHECKSUM" "$last" ;; *) cp "$MONOCODE_TEST_ARCHIVE" "$last" ;; esac\nprintf 'download\\n' >> "$MONOCODE_TEST_DOWNLOADS"\n`,
    { mode: 0o755 },
  );
  const script = readFileSync("src-tauri/src/remote_bootstrap.sh", "utf8")
    .replace('BASE="$HOME/.monocode-host"', `BASE=${quote(base)}`)
    .replace("@@VERSION@@", quote(version))
    .replace("@@RELEASE@@", "'https://example.invalid/releases'")
    .replace(
      "@@CHECKSUM_CASES@@",
      embeddedChecksum
        ? `linux-x64) EXPECTED='${createHash("sha256").update(readFileSync(archive)).digest("hex")}' ;;\n    linux-arm64) EXPECTED='' ;;\n    darwin-x64) EXPECTED='' ;;\n    darwin-arm64) EXPECTED='' ;;`
        : "linux-x64) EXPECTED='' ;;\n    linux-arm64) EXPECTED='' ;;",
    );
  const run = (forceUpgrade = false) =>
    new Promise<{ code: number | null; out: string; error: string }>(
      (resolve, reject) => {
        const child = spawn("sh", ["-s"], {
          env: {
            ...process.env,
            PATH: `${bin}:/usr/bin:/bin`,
            MONOCODE_TEST_ARCHIVE: archive,
            MONOCODE_TEST_CHECKSUM: checksumPath,
            MONOCODE_TEST_EVENTS: join(dir, "events"),
            MONOCODE_TEST_DOWNLOADS: join(dir, "downloads"),
            MONOCODE_HOST_FORCE_UPGRADE: forceUpgrade ? "1" : "0",
          },
          signal: AbortSignal.timeout(10_000),
        });
        let out = "";
        let error = "";
        child.stdout.on("data", (data) => {
          out += data;
        });
        child.stderr.on("data", (data) => {
          error += data;
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, out, error }));
        child.stdin.end(script);
      },
    );
  return { dir, base, run, useArchive, driftPackage, brokenPackage };
}
it.skipIf(process.platform === "win32")(
  "installs a verified package, handles unusual home paths, and reuses its host on reconnect",
  async () => {
    const { dir, base, run } = fixture();
    const first = await run();
    expect(first.error).toBe("");
    expect(first.code).toBe(0);
    expect(JSON.parse(first.out).port).toBe(3774);
    expect(existsSync(join(base, "bin/monocode-host"))).toBe(true);
    expect((await run()).code).toBe(0);
    // One small checksum probe happens on reconnect; the large artifact is not downloaded again.
    expect(
      readFileSync(join(dir, "downloads"), "utf8").trim().split("\n"),
    ).toHaveLength(3);
  },
);
it.skipIf(process.platform === "win32")(
  "updates an existing host only when requested, then restarts its service",
  async () => {
    const { dir, base, run } = fixture();
    expect((await run()).code).toBe(0);
    const oldRuntime = readFileSync(join(base, "runtime-path"), "utf8");
    expect((await run(true)).code).toBe(0);
    // Reinstalling the same artifact reuses its immutable runtime directory;
    // the required behavior is a service restart, not a meaningless new path.
    expect(readFileSync(join(base, "runtime-path"), "utf8")).toBe(oldRuntime);
    expect(
      readFileSync(join(dir, "events"), "utf8").trim().split("\n"),
    ).toEqual(["service install", "service uninstall", "service install"]);
    expect(
      readFileSync(join(dir, "downloads"), "utf8").trim().split("\n"),
    ).toHaveLength(4);
  },
);
it.skipIf(process.platform === "win32")(
  "rejects a corrupted package before executing or publishing it",
  async () => {
    const { dir, base, run } = fixture(true);
    const result = await run();
    expect(result.code).not.toBe(0);
    expect(result.error).toContain("checksum mismatch");
    expect(existsSync(join(base, "bin/monocode-host"))).toBe(false);
    expect(existsSync(join(dir, "events"))).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "detects checksum drift without force and replaces the runtime/service",
  async () => {
    const { dir, base, run, useArchive, driftPackage } = fixture();
    expect((await run()).code).toBe(0);
    const oldRuntime = readFileSync(join(base, "runtime-path"), "utf8");
    useArchive(driftPackage);
    const drifted = await run();
    expect(drifted.code).toBe(0);
    expect(drifted.error).toBe("");
    expect(readFileSync(join(base, "runtime-path"), "utf8")).not.toBe(oldRuntime);
    expect(
      readFileSync(join(dir, "events"), "utf8").trim().split("\n"),
    ).toEqual(["service install", "service uninstall", "service install"]);
    expect(
      readFileSync(join(dir, "downloads"), "utf8").trim().split("\n"),
    ).toHaveLength(4);
  },
);

it.skipIf(process.platform === "win32")(
  "restores the previous runtime and service when the drifted host fails verification",
  async () => {
    const { dir, base, run, useArchive, brokenPackage } = fixture();
    expect((await run()).code).toBe(0);
    const oldRuntime = readFileSync(join(base, "runtime-path"), "utf8");
    const oldSha = readFileSync(join(base, "package-sha256"), "utf8");
    useArchive(brokenPackage);
    const failed = await run();
    expect(failed.code).not.toBe(0);
    expect(failed.error).toContain("restored the previous host runtime");
    expect(readFileSync(join(base, "runtime-path"), "utf8")).toBe(oldRuntime);
    expect(readFileSync(join(base, "package-sha256"), "utf8")).toBe(oldSha);
    expect(
      readFileSync(join(dir, "events"), "utf8").trim().split("\n"),
    ).toEqual([
      "service install",
      "service uninstall",
      "service install",
      "service uninstall",
      "service install",
    ]);
  },
);

it.skipIf(process.platform === "win32")(
  "removes a crashed installer's stale lock before installing",
  async () => {
    const { base, run } = fixture();
    mkdirSync(base, { recursive: true });
    // PID 999999 is not valid on normal Linux/macOS PID spaces, so this models
    // a lock file left behind by a crashed SSH bootstrap shell.
    writeFileSync(join(base, "install.lock"), "999999\n");
    const result = await run();
    expect(result.code).toBe(0);
    expect(result.error).toBe("");
    expect(existsSync(join(base, "install.lock"))).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "repairs a corrupt immutable runtime directory instead of nesting extraction",
  async () => {
    const { base, run } = fixture();
    expect((await run()).code).toBe(0);
    const runtime = readFileSync(join(base, "runtime-path"), "utf8").trim();
    rmSync(join(runtime, "monocode-host"));
    mkdirSync(join(runtime, "unpacked"), { recursive: true });
    expect((await run(true)).code).toBe(0);
    expect(readFileSync(join(base, "runtime-path"), "utf8").trim()).toBe(runtime);
    expect(existsSync(join(runtime, "monocode-host"))).toBe(true);
    expect(existsSync(join(runtime, "unpacked"))).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "prunes stale runtimes while keeping current and rollback runtimes",
  async () => {
    const { base, run, useArchive, driftPackage } = fixture();
    expect((await run()).code).toBe(0);
    const oldRuntime = readFileSync(join(base, "runtime-path"), "utf8").trim();
    const orphan = join(base, "runtime", "0.0.0-linux-x64-0000000000000000000000000000000000000000000000000000000000000000");
    const staleTemp = join(base, "runtime", ".install-stale");
    mkdirSync(orphan, { recursive: true });
    mkdirSync(staleTemp, { recursive: true });
    useArchive(driftPackage);
    expect((await run()).code).toBe(0);
    const current = readFileSync(join(base, "runtime-path"), "utf8").trim();
    expect(existsSync(current)).toBe(true);
    expect(existsSync(oldRuntime)).toBe(true);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(staleTemp)).toBe(false);
    // A no-change reconnect must not erase the rollback runtime merely because
    // the current pointer now refers to the replacement artifact.
    expect((await run()).code).toBe(0);
    expect(existsSync(oldRuntime)).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "uses an embedded artifact checksum without runtime checksum probes",
  async () => {
    const { dir, run } = fixture(false, true);
    expect((await run()).code).toBe(0);
    expect((await run()).code).toBe(0);
    expect(
      readFileSync(join(dir, "downloads"), "utf8").trim().split("\n"),
    ).toHaveLength(1);
  },
);
