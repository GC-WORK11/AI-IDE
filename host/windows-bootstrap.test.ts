import { afterAll, beforeAll, expect, it } from "vitest";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import {
  powershell,
  powershellArgs,
  powershellEnvironment,
  psQuote,
} from "./windows";
import { version } from "../package.json";

const exec = promisify(execFile);
const windows = process.platform === "win32";
const shell = windows ? powershell() : process.env.MONOCODE_TEST_PWSH;
let directory: string;
let archive: string;
let driftArchive: string;
let brokenArchive: string;
const run = (script: string, env = {}) =>
  exec(shell!, powershellArgs(script), {
    env: powershellEnvironment({ ...process.env, ...env }),
    windowsHide: true,
    timeout: 90_000,
    maxBuffer: 128 * 1024,
  });

beforeAll(async () => {
  if (!shell) return;
  directory = mkdtempSync(join(tmpdir(), "monocode-windows-bootstrap-"));
  const makeArchive = async (name: string, connectionFails = false) => {
    const source = join(directory, `source-${name}`);
    mkdirSync(source);
    copyFileSync(process.execPath, join(source, "node.exe"));
    writeFileSync(
      join(source, "host.mjs"),
      `import { appendFileSync } from 'node:fs';
const action = process.argv[2];
if (action === '--version') console.log(${JSON.stringify(version)});
else if (action === 'service') appendFileSync(process.env.MONOCODE_TEST_EVENTS, 'service ' + process.argv[3] + '\\n');
else if (action === 'connection-info') ${connectionFails ? "process.exit(1)" : "console.log(JSON.stringify({ port: 3774, pid: 123 }))"};
else process.exit(1);
`,
    );
    const output = join(directory, `${name}.zip`);
    await run(
      `$ErrorActionPreference = 'Stop'; Compress-Archive -Path ${psQuote(join(source, "*"))} -DestinationPath ${psQuote(output)} -CompressionLevel Fastest`,
    );
    return output;
  };
  archive = await makeArchive("good");
  driftArchive = await makeArchive("drift");
  brokenArchive = await makeArchive("broken", true);
}, 90_000);
afterAll(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
});

async function install(badChecksum: boolean, initialPackage = archive, embeddedChecksum = false) {
  const fixtureDirectory = mkdtempSync(join(directory, "install-"));
  const base = join(
    fixtureDirectory,
    badChecksum ? "broken" : "host with spaces ' $ 日本語",
  );
  const packageFile = join(fixtureDirectory, "package.zip");
  copyFileSync(initialPackage, packageFile);
  const checksum = join(fixtureDirectory, badChecksum ? "bad.sha256" : "good.sha256");
  const writeChecksum = (packagePath: string, bad = false) =>
    writeFileSync(
      checksum,
      `${bad ? "0".repeat(64) : createHash("sha256").update(readFileSync(packagePath)).digest("hex")}  host.zip\n`,
    );
  writeChecksum(packageFile, badChecksum);
  const events = join(fixtureDirectory, badChecksum ? "bad.events" : "events");
  const downloads = join(
    fixtureDirectory,
    badChecksum ? "bad.downloads" : "downloads",
  );
  const overrides = `
function Download-AI-IDE([string] $Url, [string] $Destination) {
  $source = if ($Url.EndsWith('.sha256')) { ${psQuote(checksum)} } else { ${psQuote(packageFile)} }
  Copy-Item -LiteralPath $source -Destination $Destination
  Add-Content -LiteralPath ${psQuote(downloads)} -Value 'download'
}
${
  windows
    ? ""
    : `function Protect-MonoCodeDirectory([string] $Path) { }
function Expand-Archive([string] $LiteralPath, [string] $DestinationPath) {
  Microsoft.PowerShell.Archive\\Expand-Archive -LiteralPath $LiteralPath -DestinationPath $DestinationPath
  & chmod +x (Join-Path $DestinationPath 'node.exe')
}`
}
`;
  const script = readFileSync("src-tauri/src/remote_bootstrap.ps1", "utf8")
    .replace(
      "$base = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.monocode-host'",
      `$base = ${psQuote(base)}`,
    )
    .replace("@@VERSION@@", psQuote(version))
    .replace("@@RELEASE@@", "'https://example.invalid'")
    .replace("@@ACL@@", readFileSync("host/windows-acl.ps1", "utf8"))
    .replace(
      "@@CHECKSUM_CASES@@",
      embeddedChecksum
        ? `'WIN32-X64' { $expected = '${createHash("sha256").update(readFileSync(packageFile)).digest("hex")}' }`
        : "",
    )
    .replace(
      "  $launcher = \"@echo off`r`nsetlocal DisableDelayedExpansion`r`n`\"%~dp0..\\runtime\\$runtimeName\\node.exe`\" `\"%~dp0..\\runtime\\$runtimeName\\host.mjs`\" %*`r`nexit /b %errorlevel%`r`n\"",
      "  $launcher = \"#!/bin/sh`nset -eu`nDIR=`$(CDPATH= cd -- `\"`$(dirname -- `\"`$0`\")/..`\" && pwd)`nexec `\"`$DIR/runtime/$runtimeName/node.exe`\" `\"`$DIR/runtime/$runtimeName/host.mjs`\" `\"`$@`\"`n\"",
    )
    .replace(
      "  Publish-File $next (Join-Path $Bin 'monocode-host.cmd')",
      "  Publish-File $next (Join-Path $Bin 'monocode-host.cmd')\n  & chmod +x (Join-Path $Bin 'monocode-host.cmd')",
    )
    .replace(
      "New-Item -ItemType Directory -Force -Path $base | Out-Null",
      overrides +
        "\nNew-Item -ItemType Directory -Force -Path $base | Out-Null",
    );
  const file = join(fixtureDirectory, badChecksum ? "bad.ps1" : "install.ps1");
  writeFileSync(file, script);
  const launch = `try { & ([ScriptBlock]::Create([IO.File]::ReadAllText(${psQuote(file)}))) } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  return {
    base,
    downloads,
    events,
    usePackage: (packagePath: string) => {
      copyFileSync(packagePath, packageFile);
      writeChecksum(packageFile);
    },
    run: (forceUpgrade = false) =>
      run(launch, {
        PROCESSOR_ARCHITECTURE: "AMD64",
        MONOCODE_TEST_EVENTS: events,
        MONOCODE_HOST_FORCE_UPGRADE: forceUpgrade ? "1" : "0",
      }),
  };
}

it.skipIf(!shell)(
  "runs the PowerShell installer, verifies its package, and reuses the installed runtime",
  async () => {
    const fixture = await install(false);
    const result = await fixture.run();
    expect(JSON.parse(result.stdout)).toEqual({ port: 3774, pid: 123 });
    expect(existsSync(join(fixture.base, "bin", "monocode-host.cmd"))).toBe(
      true,
    );
    const pointer = readFileSync(join(fixture.base, "runtime-path"), "utf8");
    expect(JSON.parse((await fixture.run()).stdout).port).toBe(3774);
    expect(readFileSync(join(fixture.base, "runtime-path"), "utf8")).toBe(
      pointer,
    );
    expect(
      readFileSync(fixture.downloads, "utf8").trim().split(/\r?\n/),
    ).toHaveLength(3);
    if (windows) {
      const launcher = join(fixture.base, "bin", "monocode-host.cmd");
      const versionResult = await run(
        `& ${psQuote(launcher)} --version; if ($LASTEXITCODE -ne 0) { exit 1 }`,
      );
      expect(versionResult.stdout.trim()).toBe(version);
    }
  },
  90_000,
);

it.skipIf(!shell)(
  "updates an existing Windows host and restarts its service on request",
  async () => {
    const fixture = await install(false);
    await fixture.run();
    const oldRuntime = readFileSync(join(fixture.base, "runtime-path"), "utf8");
    await fixture.run(true);
    expect(readFileSync(join(fixture.base, "runtime-path"), "utf8")).toBe(
      oldRuntime,
    );
    expect(readFileSync(fixture.events, "utf8").trim().split(/\r?\n/)).toEqual([
      "service install",
      "service uninstall",
      "service install",
    ]);
    expect(
      readFileSync(fixture.downloads, "utf8").trim().split(/\r?\n/),
    ).toHaveLength(4);
  },
  90_000,
);

it.skipIf(!shell)(
  "rejects a bad Windows package before publishing or executing it",
  async () => {
    const fixture = await install(true);
    await expect(fixture.run()).rejects.toThrow("checksum mismatch");
    expect(existsSync(join(fixture.base, "runtime-path"))).toBe(false);
    expect(existsSync(fixture.events)).toBe(false);
  },
  90_000,
);

it.skipIf(!shell)(
  "detects Windows checksum drift without force and replaces the runtime/service",
  async () => {
    const fixture = await install(false);
    await fixture.run();
    const oldRuntime = readFileSync(join(fixture.base, "runtime-path"), "utf8").trim();
    fixture.usePackage(driftArchive);
    await fixture.run();
    const current = readFileSync(join(fixture.base, "runtime-path"), "utf8").trim();
    expect(current).not.toBe(oldRuntime);
    expect(existsSync(oldRuntime)).toBe(true);
    expect(readFileSync(join(fixture.base, "rollback-path"), "utf8").trim()).toBe(oldRuntime);
  },
  90_000,
);

it.skipIf(!shell)(
  "restores the previous Windows runtime when a drifted host fails verification",
  async () => {
    const fixture = await install(false);
    await fixture.run();
    const oldRuntime = readFileSync(join(fixture.base, "runtime-path"), "utf8").trim();
    fixture.usePackage(brokenArchive);
    await expect(fixture.run()).rejects.toThrow("restored the previous host runtime");
    expect(readFileSync(join(fixture.base, "runtime-path"), "utf8").trim()).toBe(oldRuntime);
    fixture.usePackage(archive);
    expect(JSON.parse((await fixture.run()).stdout).port).toBe(3774);
  },
  90_000,
);

it.skipIf(!shell)(
  "repairs a corrupt immutable Windows runtime instead of nesting extraction",
  async () => {
    const fixture = await install(false);
    await fixture.run();
    const runtime = readFileSync(join(fixture.base, "runtime-path"), "utf8").trim();
    rmSync(join(runtime, "node.exe"), { force: true });
    mkdirSync(join(runtime, "unpacked"), { recursive: true });
    await fixture.run(true);
    expect(readFileSync(join(fixture.base, "runtime-path"), "utf8").trim()).toBe(runtime);
    expect(existsSync(join(runtime, "node.exe"))).toBe(true);
    expect(existsSync(join(runtime, "unpacked"))).toBe(false);
  },
  90_000,
);

it.skipIf(!shell)(
  "prunes stale Windows runtimes while keeping current and rollback runtimes",
  async () => {
    const fixture = await install(false);
    await fixture.run();
    const oldRuntime = readFileSync(join(fixture.base, "runtime-path"), "utf8").trim();
    const orphan = join(fixture.base, "runtime", `0.0.0-win32-x64-${"0".repeat(64)}`);
    const staleTemp = join(fixture.base, "runtime", ".install-stale");
    mkdirSync(orphan, { recursive: true });
    mkdirSync(staleTemp, { recursive: true });
    fixture.usePackage(driftArchive);
    await fixture.run();
    const current = readFileSync(join(fixture.base, "runtime-path"), "utf8").trim();
    expect(existsSync(current)).toBe(true);
    expect(existsSync(oldRuntime)).toBe(true);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(staleTemp)).toBe(false);
    await fixture.run();
    expect(existsSync(oldRuntime)).toBe(true);
  },
  90_000,
);

it.skipIf(!shell)(
  "uses an embedded Windows artifact checksum without runtime checksum probes",
  async () => {
    const fixture = await install(false, archive, true);
    expect(JSON.parse((await fixture.run()).stdout).port).toBe(3774);
    expect(JSON.parse((await fixture.run()).stdout).port).toBe(3774);
    expect(readFileSync(fixture.downloads, "utf8").trim().split(/\r?\n/)).toHaveLength(1);
  },
  90_000,
);
