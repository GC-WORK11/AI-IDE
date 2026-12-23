import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { constants } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChildBackend } from "../src/integrations/harness/core/child";
import { devinAskEditsConfig } from "../src/integrations/harness/providers/devin/devinProtocol";
import {
  isRemoteProvider,
  type RemoteProvider,
} from "../src/features/connections/model/protocol";
import { providerLaunch, resolveProvider } from "./process";
import { providerChildEnvironment } from "./login-shell-env";
import { PtyManager } from "./pty";

const exec = promisify(execFile);
const ALLOWED_EXEC_ARGS: readonly (readonly string[])[] = [
  ["--version"],
  ["--list-models"],
  ["models", "--verbose"],
  ["models", "--json"],
  ["models"],
  ["status", "--json"],
  ["agent", "list"],
];
// OpenCode 2.x runs as a background service; other providers' CLIs may give
// these subcommands unrelated meanings, so they stay OpenCode-only.
const OPENCODE_EXEC_ARGS: readonly (readonly string[])[] = [
  ["service", "status"],
  ["service", "start"],
  ["service", "get", "password"],
];
// Devin reads its login location from `auth status`.
const DEVIN_EXEC_ARGS: readonly (readonly string[])[] = [["auth", "status"]];

// Mirrors src-tauri/src/harness_updates.rs: only npm-published CLIs with
// their own self-update command are updatable. Other installation layouts are
// deliberately not guessed from the resolved binary path.
const NPM_PACKAGES: Partial<Record<RemoteProvider, string>> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  opencode: "opencode-ai",
  pi: "@earendil-works/pi-coding-agent",
};
const UPDATE_ARGS: Partial<Record<RemoteProvider, readonly string[]>> = {
  claude: ["update"],
  codex: ["update"],
  opencode: ["upgrade"],
  pi: ["update", "--self"],
};
let launchUpdateCheckClaimed = false;

function lastOutputLine(stdout: unknown, stderr: unknown): string {
  for (const value of [stderr, stdout]) {
    const lines = String(value ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length) return lines.at(-1)!;
  }
  return "Update failed";
}

function execWithClosedInput(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutSize = 0;
    let stderrSize = 0;
    const timer = setTimeout(() => child.kill(), 300_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutSize += chunk.length;
      if (stdoutSize <= 8 * 1024 * 1024) stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrSize += chunk.length;
      if (stderrSize <= 8 * 1024 * 1024) stderr.push(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

function execArgsAllowed(provider: RemoteProvider, args: string[]): boolean {
  const matches = (allowed: readonly string[]) =>
    allowed.length === args.length &&
    allowed.every((arg, index) => arg === args[index]);
  return (
    ALLOWED_EXEC_ARGS.some(matches) ||
    (provider === "opencode" && OPENCODE_EXEC_ARGS.some(matches)) ||
    (provider === "devin" && DEVIN_EXEC_ARGS.some(matches)) ||
    (provider === "grok" &&
      args.length === 4 &&
      args[0] === "--no-auto-update" &&
      args[1] === "sessions" &&
      args[2] === "delete" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(args[3]))
  );
}

/** The user config file Devin itself reads. */
function devinUserConfigPath(): string {
  if (process.platform === "win32")
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "devin", "config.json");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "devin", "config.json");
}

/**
 * Supervised `devin acp` runs with a copy of the user's config plus an ask
 * rule for every write (see devin_config.rs). Named by content so a running
 * child's file is never rewritten.
 */
async function devinAskEditsArgs(): Promise<string[]> {
  let user: string | null = null;
  try {
    user = await readFile(devinUserConfigPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const config = devinAskEditsConfig(user);
  const dir = join(homedir(), ".monocode-host", "devin");
  const hash = createHash("sha256").update(config).digest("hex").slice(0, 16);
  const file = join(dir, `supervised-${hash}.json`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(file, config, { mode: 0o600, flag: "wx" }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  return ["--config", file];
}

function loopbackUrl(value: unknown): string {
  const url = new URL(String(value));
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw new Error("OpenCode HTTP is limited to localhost");
  return url.href;
}

function validateBinaryOverride(provider: unknown, value: unknown): string {
  if (!isRemoteProvider(provider)) throw new Error("Unsupported provider");
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 4096 ||
    value.includes("\0") ||
    !isAbsolute(value.trim())
  )
    throw new Error("Enter an absolute provider CLI path");
  return value.trim();
}

async function existingExecutable(path: string): Promise<string> {
  const javascript = /\.(cjs|mjs|js)$/i.test(path);
  await access(
    path,
    process.platform === "win32" || javascript ? constants.F_OK : constants.X_OK,
  );
  if (!(await stat(path)).isFile()) throw new Error("Provider CLI path is not a file");
  return path;
}

function scrubControlPlaneSecrets(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  delete environment.AI_ID_ACCESS_TOKEN;
  delete environment.AIID_ACCESS_TOKEN;
  delete environment.AI_ID_PAIRING_SECRET;
  return environment;
}

/** Native process implementation for the headless execution proof. */
export class HostChildBackend implements ChildBackend {
  private events = new EventEmitter();
  private readonly ptys = new PtyManager((event, payload) =>
    this.emit(event, payload),
  );
  private children = new Map<string, ChildProcessWithoutNullStreams>();
  private streams = new Map<string, AbortController>();
  private closing = false;

  private readonly detectedBinaries: Partial<Record<RemoteProvider, string>>;
  private overrides: Partial<Record<RemoteProvider, string>> = {};

  constructor(binaries: Partial<Record<RemoteProvider, string>> = {}) {
    // Keep the caller-owned map live: provider resolution can change after a
    // CLI update, and model catalog invalidation must observe the new path.
    this.detectedBinaries = binaries;
    this.events.setMaxListeners(0);
  }

  async resolve(provider: RemoteProvider): Promise<string> {
    return this.overrides[provider] ?? this.detectedBinaries[provider] ?? resolveProvider(provider);
  }

  async listen<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<() => void> {
    this.events.on(event, handler);
    return () => {
      this.events.off(event, handler);
    };
  }

  private emit(event: string, payload: unknown): void {
    this.events.emit(event, { payload });
  }

  async invoke<T>(
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const id = String(args.sessionId ?? "");
    if (command === "harness_runtime_binary_paths") {
      const input = args.paths;
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw new Error("Invalid provider binary paths");
      const next: Partial<Record<RemoteProvider, string>> = {};
      for (const [provider, value] of Object.entries(input)) {
        if (!isRemoteProvider(provider)) continue;
        if (typeof value === "string" && value.trim()) {
          if (value.length > 4096 || value.includes("\0") || !isAbsolute(value.trim()))
            throw new Error("Enter an absolute provider CLI path");
          next[provider] = value.trim();
        }
      }
      this.overrides = next;
      return { ...this.overrides } as T;
    }
    if (command === "harness_resolve_configured") {
      const provider = args.provider;
      if (!isRemoteProvider(provider)) throw new Error("Unsupported provider");
      const path = await existingExecutable(validateBinaryOverride(provider, args.binaryPath));
      return {
        path,
        ...(provider === "antigravity"
          ? { args: process.platform === "linux" ? ["--uid="] : [] }
          : {}),
      } as T;
    }
    if (command.startsWith("harness_resolve_")) {
      const provider = command.slice("harness_resolve_".length);
      if (!isRemoteProvider(provider))
        throw new Error(`Unsupported provider: ${provider}`);
      return {
        path: await this.resolve(provider),
        ...(provider === "antigravity"
          ? { args: process.platform === "linux" ? ["--uid="] : [] }
          : {}),
      } as T;
    }
    if (command === "harness_update_check_claim") {
      const first = !launchUpdateCheckClaimed;
      launchUpdateCheckClaimed = true;
      return first as T;
    }
    if (command === "harness_latest_version") {
      const provider = args.provider;
      if (!isRemoteProvider(provider) || !NPM_PACKAGES[provider])
        throw new Error(`No update feed for harness: ${String(provider)}`);
      const response = await fetch(
        `https://registry.npmjs.org/${NPM_PACKAGES[provider]}/latest`,
        {
          headers: { Accept: "application/json", "User-Agent": "AI-IDE" },
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`);
      const body = await response.json() as { version?: unknown };
      if (typeof body.version !== "string" || !body.version.trim())
        throw new Error("npm registry returned no version");
      return body.version.trim() as T;
    }
    if (command === "harness_update") {
      const provider = args.binaryProvider;
      if (!isRemoteProvider(provider)) throw new Error(`No updater for harness: ${String(provider)}`);
      const updateArgs = UPDATE_ARGS[provider];
      if (!updateArgs) throw new Error(`No updater for harness: ${String(provider)}`);
      const expected = typeof args.binaryPath === "string" && args.binaryPath.trim()
        ? await existingExecutable(validateBinaryOverride(provider, args.binaryPath))
        : await this.resolve(provider);
      if (String(args.command) !== expected)
        throw new Error("harness_update: not a resolved harness CLI");
      const launch = await providerLaunch(expected, [...updateArgs]);
      const childEnv = scrubControlPlaneSecrets(await providerChildEnvironment(provider));
      try {
        await execWithClosedInput(launch.command, launch.args, childEnv);
      } catch (reason) {
        const failure = reason as { stdout?: unknown; stderr?: unknown; message?: unknown };
        throw new Error(lastOutputLine(failure.stdout, failure.stderr));
      }
      return undefined as T;
    }
    switch (command) {
      case "harness_exec": {
        const provider = args.binaryProvider;
        if (!isRemoteProvider(provider))
          throw new Error("Unsupported headless catalog command");
        const commandPath = typeof args.binaryPath === "string" && args.binaryPath.trim()
          ? await existingExecutable(validateBinaryOverride(provider, args.binaryPath))
          : await this.resolve(provider);
        if (
          args.command !== commandPath ||
          !Array.isArray(args.args) ||
          !args.args.every((arg) => typeof arg === "string") ||
          !execArgsAllowed(provider, args.args as string[])
        )
          throw new Error("Unsupported headless catalog command");
        const launch = await providerLaunch(commandPath, args.args as string[]);
        const childEnv = scrubControlPlaneSecrets(await providerChildEnvironment(provider));
        const { stdout } = await exec(launch.command, launch.args, {
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          timeout: 10_000,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
          env: childEnv,
        });
        return stdout as T;
      }
      case "harness_free_port": {
        const server = createServer();
        try {
          return await new Promise<T>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (!address || typeof address === "string")
                reject(new Error("Could not reserve a local port"));
              else resolve(address.port as T);
            });
          });
        } finally {
          server.close();
        }
      }
      case "harness_http": {
        const url = loopbackUrl(args.url);
        const response = await fetch(url, {
          method: String(args.method),
          headers: args.headers as Record<string, string> | undefined,
          body: args.body as string | undefined,
          redirect: "error",
          signal: AbortSignal.timeout(
            typeof args.timeoutMs === "number"
              ? Math.max(1, args.timeoutMs)
              : 30_000,
          ),
        });
        return { status: response.status, body: await response.text() } as T;
      }
      case "harness_sse_open": {
        const url = loopbackUrl(args.url);
        this.stopStream(id);
        const controller = new AbortController();
        this.streams.set(id, controller);
        void this.readStream(
          id,
          url,
          args.headers as Record<string, string> | undefined,
          controller,
        );
        return undefined as T;
      }
      case "harness_sse_close":
        this.stopStream(id);
        return undefined as T;
      case "harness_read_text_file": {
        const path = String(args.path ?? "");
        const info = await stat(path);
        if (!info.isFile() || info.size > 8 * 1024 * 1024)
          throw new Error("File is not a readable text file of at most 8 MiB");
        const bytes = await readFile(path);
        if (bytes.includes(0))
          throw new Error("Binary file is not readable as text");
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes) as T;
      }
      case "harness_spawn":
        return (await this.start(id, args)) as T;
      case "harness_write": {
        const child = this.children.get(id);
        if (!child || child.stdin.destroyed)
          throw new Error("Provider process is not running");
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Provider stdin write timed out")),
            15_000,
          );
          child.stdin.write(`${String(args.line)}\n`, (error) => {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve();
          });
        });
        return undefined as T;
      }
      case "harness_kill":
        await this.kill(id);
        return undefined as T;
      case "harness_kill_all":
        await this.close();
        return undefined as T;
      case "pty_spawn":
        await this.ptys.spawn(
          String(args.id ?? ""),
          String(args.cwd ?? ""),
          Number(args.cols ?? 80),
          Number(args.rows ?? 24),
        );
        return undefined as T;
      case "pty_write":
        this.ptys.write(String(args.id ?? ""), String(args.data ?? ""));
        return undefined as T;
      case "pty_resize":
        this.ptys.resize(
          String(args.id ?? ""),
          Number(args.cols ?? 80),
          Number(args.rows ?? 24),
        );
        return undefined as T;
      case "pty_status":
        return this.ptys.status(String(args.id ?? "")) as T;
      case "pty_kill":
        this.ptys.kill(String(args.id ?? ""));
        return undefined as T;
      case "pty_kill_all":
        this.ptys.killAll();
        return undefined as T;
      default:
        throw new Error(`Unsupported headless process operation: ${command}`);
    }
  }

  private stopStream(id: string): void {
    this.streams.get(id)?.abort();
    this.streams.delete(id);
  }

  private async readStream(
    id: string,
    url: string,
    headers: Record<string, string> | undefined,
    controller: AbortController,
  ): Promise<void> {
    let error: string | undefined;
    try {
      const response = await fetch(url, {
        headers: { Accept: "text/event-stream", ...headers },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok || !response.body)
        throw new Error(
          `OpenCode event stream returned HTTP ${response.status}`,
        );
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let data: string[] = [];
      let dataLength = 0;
      while (!controller.signal.aborted) {
        const next = await reader.read();
        if (next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
        if (buffer.length > 8 * 1024 * 1024)
          throw new Error("OpenCode event stream frame is too large");
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          if (!line) {
            if (data.length)
              this.emit("harness-sse", {
                sessionId: id,
                data: data.join("\n"),
              });
            data = [];
            dataLength = 0;
          } else if (line.startsWith("data:")) {
            const piece = line.slice(5).replace(/^ /, "");
            dataLength += piece.length;
            if (dataLength > 8 * 1024 * 1024)
              throw new Error("OpenCode event stream frame is too large");
            data.push(piece);
          }
        }
      }
    } catch (reason) {
      if (!controller.signal.aborted)
        error = reason instanceof Error ? reason.message : String(reason);
    } finally {
      if (this.streams.get(id) === controller) this.streams.delete(id);
      this.emit("harness-sse-end", { sessionId: id, error });
    }
  }

  private async start(
    id: string,
    args: Record<string, unknown>,
  ): Promise<number> {
    if (this.closing) throw new Error("Host is stopping");
    await this.kill(id);
    if (this.closing) throw new Error("Host is stopping");
    const account = args.account as { id?: string } | undefined;
    if (account?.id && account.id !== "default")
      throw new Error(
        "Named provider accounts are not supported by this host yet",
      );
    let commandArgs = args.args as string[];
    if (args.devinAskEdits) {
      if (
        args.binaryProvider !== "devin" ||
        commandArgs.length !== 1 ||
        commandArgs[0] !== "acp"
      )
        throw new Error("Edit approvals are only supported for `devin acp`");
      // `--config` is a global option, so it precedes the subcommand.
      commandArgs = [...(await devinAskEditsArgs()), ...commandArgs];
    }
    if (isRemoteProvider(args.binaryProvider)) {
      const expected = typeof args.binaryPath === "string" && args.binaryPath.trim()
        ? await existingExecutable(validateBinaryOverride(args.binaryProvider, args.binaryPath))
        : await this.resolve(args.binaryProvider);
      if (String(args.command) !== expected)
        throw new Error("Provider command does not match its validated binary");
    }
    const launch = await providerLaunch(String(args.command), commandArgs);
    if (this.closing) throw new Error("Host is stopping");
    const childEnv: NodeJS.ProcessEnv = scrubControlPlaneSecrets({
      ...(await providerChildEnvironment(args.binaryProvider)),
      MONOCODE_HOST: "1",
    });
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./provider-guard.mjs", import.meta.url)),
        launch.command,
        ...launch.args,
      ],
      {
        cwd: String(args.cwd),
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        env: childEnv,
      },
    );
    this.children.set(id, child);
    child.stdin.on("error", () => {
      /* write callbacks report failures */
    });
    this.lines(child, id, "stdout");
    this.lines(child, id, "stderr");
    child.on("close", (code) => {
      if (this.children.get(id) === child) this.children.delete(id);
      this.emit("harness-exit", { sessionId: id, code, pid: child.pid });
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    return child.pid!;
  }

  private lines(
    child: ChildProcessWithoutNullStreams,
    id: string,
    stream: "stdout" | "stderr",
  ): void {
    let buffer = "";
    child[stream].setEncoding("utf8");
    child[stream].on("data", (data: string) => {
      buffer += data;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (line.length > 8 * 1024 * 1024) {
          void this.kill(id);
          return;
        }
        this.emit(`harness-${stream}`, { sessionId: id, line });
      }
      if (buffer.length > 8 * 1024 * 1024) {
        buffer = "";
        void this.kill(id);
      }
    });
    child[stream].on("end", () => {
      if (buffer)
        this.emit(`harness-${stream}`, { sessionId: id, line: buffer });
    });
  }

  private signal(
    child: ChildProcessWithoutNullStreams,
    signal: NodeJS.Signals,
  ): void {
    try {
      if (process.platform === "win32") child.kill(signal);
      else if (child.pid) process.kill(-child.pid, signal);
    } catch {
      /* already exited */
    }
  }

  async kill(id: string): Promise<void> {
    const child = this.children.get(id);
    if (!child) return;
    this.children.delete(id);
    if (process.platform === "win32") {
      // Kill descendants while the leader still exists. Closing stdin first
      // can let the leader exit, making its remaining children untraceable.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          await exec(
            join(
              process.env.SystemRoot ?? "C:\\Windows",
              "System32",
              "taskkill.exe",
            ),
            ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true, timeout: 10_000 },
          );
        } catch {
          child.kill();
        }
      }
      child.stdin.destroy();
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      return;
    }
    child.stdin.destroy();
    this.signal(child, "SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.signal(child, "SIGKILL");
        resolve();
        // The guard needs a full second to escalate against the provider's
        // separate process group before we may kill the guard itself.
      }, 3_000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    this.ptys.killAll();
    for (const id of this.streams.keys()) this.stopStream(id);
    await Promise.all([...this.children.keys()].map((id) => this.kill(id)));
  }
}
