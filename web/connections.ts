import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import net, { createServer, type Server, type Socket } from "node:net";
import http from "node:http";
import https from "node:https";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { version } from "../package.json";
import type { RemoteMachine, SshSetup } from "../src/features/connections/model/protocol";
import unixBootstrapTemplate from "./remote_bootstrap.sh";
import windowsBootstrapTemplate from "./remote_bootstrap.ps1";
import windowsAcl from "./windows-acl.ps1";
import type { HostPackages } from "./host-packages";
import { writeFileDurably } from "./durable";

export type StoredMachine = {
  id: string;
  name: string;
  endpoint: string;
  environmentId: string;
  token: string;
  ssh?: { target: string; port?: number | null; remotePort: number } | null;
};

type Machine = RemoteMachine;
type TunnelState = {
  child: ChildProcess;
  endpoint: string;
  stderr: string;
  socketDirectory?: string;
  cleaned?: boolean;
};

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const powershellQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;

function publicMachine(machine: StoredMachine): Machine {
  return {
    id: machine.id,
    name: machine.name,
    endpoint: machine.endpoint,
    environmentId: machine.environmentId,
    ssh: machine.ssh ?? null,
  };
}

function validateTarget(target: string, port?: number | null): string {
  const value = target.trim();
  if (
    !value ||
    value.length > 255 ||
    value.startsWith("-") ||
    (port != null && (!Number.isInteger(port) || port < 1 || port > 65535)) ||
    !![...value].some(
      (char) =>
        !/[A-Za-z0-9._\-@:\[\]]/.test(char),
    ) ||
    (value.match(/@/g) ?? []).length > 1 ||
    value.startsWith("@") ||
    value.endsWith("@")
  ) {
    throw new Error(
      "Enter an SSH hostname or alias, such as user@my-mac-mini, and a valid port.",
    );
  }
  return value;
}

function endpointUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter a valid host URL");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let loopback = host === "localhost";
  if (!loopback) {
    const parts = host.split(".");
    loopback =
      parts.length === 4 &&
      parts.every((part) => /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255) &&
      Number(parts[0]) === 127;
    loopback ||= host === "::1";
  }
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback)))
    throw new Error("Use HTTPS, or an HTTP loopback address forwarded through SSH");
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new Error("Host URL must contain only the scheme, hostname, and port");
  return url.toString().replace(/\/$/, "");
}

async function readJsonLines(stream: NodeJS.ReadableStream): Promise<string> {
  let out = "";
  stream.setEncoding("utf8");
  for await (const chunk of stream) {
    out += chunk;
    if (out.length > MAX_OUTPUT_BYTES) out = out.slice(-MAX_OUTPUT_BYTES);
  }
  return out;
}

function sshArgs(target: string, port: number | null | undefined, interactive: boolean): string[] {
  const args = [
    "-T",
    "-o", "ConnectTimeout=15",
    "-o", "ConnectionAttempts=1",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", "PermitLocalCommand=no",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "StrictHostKeyChecking=ask",
    "-o", "NumberOfPasswordPrompts=3",
    "-o", "ForkAfterAuthentication=no",
    "-o", `BatchMode=${interactive ? "no" : "yes"}`,
  ];
  if (port) args.push("-p", String(port));
  return args;
}

const ASKPASS_HELPER = `import net from "node:net";
const address = process.env.AI_ID_SSH_ASKPASS_ADDRESS;
const secret = process.env.AI_ID_SSH_ASKPASS_SECRET;
if (!address || !secret) process.exit(1);
const prompt = process.argv[2] || "SSH authentication";
const hint = process.env.SSH_ASKPASS_PROMPT || "";
const confirm = hint === "confirm" || prompt.includes("(yes/no/[fingerprint])") || prompt.includes("(yes/no)");
const [host, port] = address.split(":");
const socket = net.createConnection({ host, port: Number(port) });
let out = "";
socket.setTimeout(130000, () => socket.destroy());
socket.on("connect", () => socket.write(JSON.stringify({ secret, prompt, confirm }) + "\\n"));
socket.on("data", (chunk) => { out += chunk; });
socket.on("end", () => {
  try {
    const answer = JSON.parse(out.trim());
    if (typeof answer === "string") {
      process.stdout.write(answer + "\\n");
      process.exit(confirm && answer !== "yes" ? 1 : 0);
    }
  } catch {}
  process.exit(1);
});
socket.on("error", () => process.exit(1));
socket.on("timeout", () => process.exit(1));
`;

type AskRequest = { secret: string; prompt: string; confirm: boolean };

class AskpassServer {
  private server: Server;
  readonly address: string;
  secret = randomBytes(32).toString("base64url");
  private readonly sockets = new Set<Socket>();

  private constructor(server: Server, port: number, sockets: Set<Socket>) {
    this.server = server;
    this.sockets = sockets;
    this.address = `127.0.0.1:${port}`;
  }

  static async start(
    handler: (prompt: string, confirm: boolean) => Promise<string | null>,
  ): Promise<AskpassServer> {
    const expected = randomBytes(32).toString("base64url");
    const bridgeSockets = new Set<Socket>();
    const server = createServer((socket) => {
      bridgeSockets.add(socket);
      socket.once("close", () => bridgeSockets.delete(socket));
      socket.setEncoding("utf8");
      socket.setTimeout(5000);
      let data = "";
      socket.on("data", (chunk) => {
        data += chunk;
        if (data.length > 16 * 1024) {
          socket.destroy();
          return;
        }
        if (!data.includes("\n")) return;
        void (async () => {
          try {
            const request = JSON.parse(data.trim()) as AskRequest;
            const valid =
              request.secret.length === expected.length &&
              timingSafeEqual(Buffer.from(request.secret), Buffer.from(expected));
            if (!valid) {
              socket.destroy();
              return;
            }
            const answer = await handler(request.prompt, request.confirm);
            socket.end(`${JSON.stringify(answer)}\n`);
          } catch (error) {
            console.error(`[ssh-askpass] bridge error ${error instanceof Error ? error.message : String(error)}`);
            socket.destroy();
          }
        })();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("SSH prompt bridge failed");
    const bridge = new AskpassServer(server, address.port, bridgeSockets);
    bridge.secret = expected;
    return bridge;
  }

  close(): void {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.server.close();
  }
}

export class SshJob {
  readonly viewValue: SshSetup;
  private answerValue: string | null | undefined;
  private waiters: Array<(value: string | null) => void> = [];
  private timer?: NodeJS.Timeout;
  cancelled = false;
  private completion: Promise<void> = Promise.resolve();

  constructor() {
    this.viewValue = {
      id: randomUUID(),
      message: "Connecting to SSH and setting up AI-IDE Host…",
      prompt: null,
      done: false,
      error: null,
      machine: null,
    };
  }

  view(): SshSetup {
    return structuredClone(this.viewValue);
  }

  message(text: string): void {
    this.viewValue.message = text;
  }

  cancel(): void {
    if (this.viewValue.done) return;
    this.cancelled = true;
    this.finishPrompt(null);
  }

  complete(machine?: Machine, error?: string): void {
    this.viewValue.done = true;
    this.viewValue.prompt = null;
    this.viewValue.machine = machine ?? null;
    this.viewValue.error = error ?? null;
    this.viewValue.message = error ? "Connection failed" : "Connected";
    this.finishPrompt(null);
  }

  answer(promptId: string, answer: string): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const prompt = this.viewValue.prompt;
    if (!prompt || prompt.id !== promptId) throw new Error("This SSH prompt has expired");
    if (
      answer.length > 8192 ||
      /[\n\r\0]/.test(answer) ||
      (prompt.confirm && answer !== "yes" && answer !== "no")
    )
      throw new Error("Invalid SSH prompt response");
    this.answerValue = answer;
    this.viewValue.prompt = null;
    for (const resolve of this.waiters.splice(0)) resolve(answer);
  }

  prompt(message: string, confirm: boolean): Promise<string | null> {
    this.finishPrompt(null);
    this.viewValue.prompt = { id: randomUUID(), message, confirm };
    this.answerValue = undefined;
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.timer = setTimeout(() => {
        this.finishPrompt(null);
      }, 120_000);
    });
  }

  private finishPrompt(value: string | null): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.viewValue.prompt = null;
    for (const resolve of this.waiters.splice(0)) resolve(value);
  }

  takeAnswer(): string | null | undefined {
    return this.answerValue;
  }

  track(task: Promise<unknown>): void {
    this.completion = task.then(
      () => undefined,
      () => undefined,
    );
  }

  settled(): Promise<void> {
    return this.completion;
  }
}

export class WebConnections {
  private readonly file: string;
  private machines = new Map<string, StoredMachine>();
  private jobs = new Map<string, SshJob>();
  private tunnels = new Map<string, TunnelState>();
  private reconnecting = new Map<string, Promise<string>>();
  private readonly askpassDir: string;

  constructor(dataDir: string, private readonly hostPackages: HostPackages | null = null) {
    this.file = join(dataDir, "remote-machines.json");
    this.askpassDir = join(dataDir, "askpass");
  }

  async load(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    try {
      const rows = JSON.parse(await readFile(this.file, "utf8")) as StoredMachine[];
      for (const row of rows) if (row?.id && row.token) this.machines.set(row.id, row);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async save(): Promise<void> {
    writeFileDurably(this.file, JSON.stringify([...this.machines.values()], null, 2));
  }

  list(): Machine[] {
    return [...this.machines.values()].map(publicMachine);
  }

  stored(id: string): StoredMachine {
    const machine = this.machines.get(id);
    if (!machine) throw new Error("Machine is no longer connected");
    return machine;
  }

  machineForEnvironment(environmentId: string): StoredMachine | undefined {
    return [...this.machines.values()].find((machine) => machine.environmentId === environmentId);
  }

  async upsert(machine: StoredMachine): Promise<Machine> {
    for (const [id, existing] of this.machines) {
      if (existing.environmentId === machine.environmentId && id !== machine.id) {
        machine.id = id;
        if (!machine.ssh) machine.ssh = existing.ssh;
        break;
      }
    }
    this.machines.set(machine.id, machine);
    await this.save();
    return publicMachine(machine);
  }

  async connect(name: string, url: string, token: string): Promise<Machine> {
    const endpoint = endpointUrl(url);
    const secret = token.trim();
    if (!/^[\w-]{43}$/.test(secret))
      throw new Error("Enter the device token issued by monocode-host pair");
    const descriptor = await this.rpcRaw(endpoint, secret, undefined, "environment.describe", {});
    if (descriptor.protocolVersion !== 1 || typeof descriptor.environmentId !== "string")
      throw new Error("This host uses an incompatible protocol version");
    const machine: StoredMachine = {
      id: randomUUID(),
      name: name.trim().slice(0, 100) || String(descriptor.name ?? "Remote machine"),
      endpoint,
      environmentId: descriptor.environmentId,
      token: secret,
      ssh: null,
    };
    return this.upsert(machine);
  }

  async disconnect(machineId: string): Promise<void> {
    this.machines.delete(machineId);
    this.stopTunnel(machineId);
    await this.save();
  }

  async request<T>(machineId: string, method: string, params: unknown = {}): Promise<T> {
    const machine = this.stored(machineId);
    let endpoint = machine.endpoint;
    if (machine.ssh) endpoint = await this.tunnelEndpoint(machineId, machine);
    try {
      return await this.rpcRaw(endpoint, machine.token, machine.environmentId, method, params) as T;
    } catch (error) {
      if (machine.ssh && /unreachable|did not complete|fetch failed/i.test(String(error))) {
        this.stopTunnel(machineId);
      }
      throw error;
    }
  }

  private async rpcRaw(
    endpoint: string,
    token: string,
    environmentId: string | undefined,
    method: string,
    params: unknown,
  ): Promise<any> {
    const timeoutMs = method === "text.prompt" ? 130_000 : 30_000;
    try {
      return await new Promise((resolvePromise, rejectPromise) => {
        let transport: typeof http | typeof https = http;
        let options: http.RequestOptions;
        if (endpoint.startsWith("unix://")) {
          let socketPath: string;
          try {
            socketPath = decodeURIComponent(endpoint.slice("unix://".length));
          } catch {
            rejectPromise(new Error("Invalid host tunnel endpoint"));
            return;
          }
          options = { socketPath, path: "/rpc" };
        } else {
          let url: URL;
          try {
            url = new URL(`${endpoint}/rpc`);
          } catch {
            rejectPromise(new Error("Invalid host URL"));
            return;
          }
          transport = url.protocol === "https:" ? https : http;
          options = {
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
          };
        }
        const request = transport.request({
          ...options,
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
        }, (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.byteLength;
            if (size <= MAX_RESPONSE_BYTES) chunks.push(chunk);
          });
          response.on("end", () => {
            if (size > MAX_RESPONSE_BYTES) {
              rejectPromise(new Error("Host response is too large"));
              return;
            }
            try {
              const body = Buffer.concat(chunks).toString("utf8");
              const value = JSON.parse(body) as { result?: unknown; error?: string };
              if (value.error) throw new Error(`Host rejected request: ${value.error}`);
              if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300)
                throw new Error(`Host returned HTTP ${response.statusCode}`);
              if (!("result" in value)) throw new Error("Invalid host response");
              resolvePromise(value.result);
            } catch (error) {
              rejectPromise(error);
            }
          });
        });
        request.setTimeout(timeoutMs, () => {
          request.destroy(Object.assign(new Error("The host request did not complete. Retry to confirm its result."), { name: "AbortError" }));
        });
        request.on("error", rejectPromise);
        request.end(JSON.stringify({ version: 1, environmentId, method, params }));
      });
    } catch (error) {
      if ((error as Error).name === "AbortError")
        throw new Error("The host request did not complete. Retry to confirm its result.");
      if (error instanceof TypeError || (error as NodeJS.ErrnoException).code)
        throw new Error("Machine is unreachable. Check the host and SSH tunnel, then reconnect.");
      throw error;
    }
  }

  beginSsh(targetValue: string, name: string, port?: number | null): string {
    const target = validateTarget(targetValue, port);
    if ([...this.jobs.values()].some((job) => !job.viewValue.done))
      throw new Error("Another SSH connection is being set up. Finish or cancel it first.");
    const job = new SshJob();
    this.jobs.set(job.viewValue.id, job);
    const task = this.runSshJob(job, target, name, port ?? null, false);
    job.track(task);
    void task.then(
      (machine) => job.complete(machine),
      (error) => job.complete(undefined, error instanceof Error ? error.message : String(error)),
    );
    return job.viewValue.id;
  }

  reconnectSsh(machineId: string, upgrade = false): string {
    const machine = this.stored(machineId);
    if (!machine.ssh) throw new Error("This connection does not use SSH");
    if ([...this.jobs.values()].some((job) => !job.viewValue.done))
      throw new Error("Another SSH connection is being set up. Finish or cancel it first.");
    const job = new SshJob();
    this.jobs.set(job.viewValue.id, job);
    const task = this.runSshJob(
      job,
      machine.ssh.target,
      machine.name,
      machine.ssh.port ?? null,
      upgrade,
      machine,
    );
    job.track(task);
    void task.then((next) => job.complete(next), (error) =>
      job.complete(undefined, error instanceof Error ? error.message : String(error)),
    );
    return job.viewValue.id;
  }

  sshJob(jobId: string): SshJob {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error("Connection setup has expired");
    return job;
  }

  private async prepareAskpass(job: SshJob): Promise<{ env: NodeJS.ProcessEnv; close: () => void }> {
    await mkdir(this.askpassDir, { recursive: true, mode: 0o700 });
    const helper = join(this.askpassDir, "askpass.mjs");
    const wrapper = join(this.askpassDir, "askpass.sh");
    if (!existsSync(helper) || (await readFile(helper, "utf8").catch(() => "")) !== ASKPASS_HELPER)
      await writeFile(helper, ASKPASS_HELPER, { mode: 0o700 });
    const shell = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(helper)} "$@"\n`;
    if (!existsSync(wrapper) || (await readFile(wrapper, "utf8").catch(() => "")) !== shell)
      await writeFile(wrapper, shell, { mode: 0o700 });
    await chmod(helper, 0o700);
    await chmod(wrapper, 0o700);
    const bridge = await AskpassServer.start((message, confirm) => job.prompt(message, confirm));
    return {
      env: {
        SSH_ASKPASS: wrapper,
        SSH_ASKPASS_REQUIRE: "force",
        DISPLAY: "ai-id:0",
        AI_ID_SSH_ASKPASS_ADDRESS: bridge.address,
        AI_ID_SSH_ASKPASS_SECRET: bridge.secret,
      },
      close: () => bridge.close(),
    };
  }

  private async runRemoteCommand(
    target: string,
    port: number | null,
    remoteArgs: string[],
    stdinText: string | ((remotePort: number) => string),
    job: SshJob,
    extraSshArgs: string[] = [],
  ): Promise<string> {
    if (job.cancelled) throw new Error("Connection cancelled");
    const askpass = await this.prepareAskpass(job);
    const child = spawn(
      "ssh",
      [...sshArgs(target, port, true), ...extraSshArgs, "--", target, ...remoteArgs],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...askpass.env, LC_ALL: "C" },
      },
    );
    child.stdin.on("error", () => undefined);
    let stdinWritten = false;
    const writeStdin = (remotePort?: number) => {
      if (stdinWritten) return;
      stdinWritten = true;
      child.stdin.end(
        typeof stdinText === "function" ? stdinText(remotePort ?? 0) : stdinText,
      );
    };
    const stdoutPromise = readJsonLines(child.stdout);
    const stderrPromise = new Promise<string>((resolve) => {
      let output = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        output = (output + chunk).slice(-MAX_OUTPUT_BYTES);
        if (typeof stdinText !== "function" || stdinWritten) return;
        const allocated = /Allocated port (\d+) for remote forward/.exec(output);
        if (allocated) writeStdin(Number(allocated[1]));
      });
      child.stderr.once("end", () => resolve(output));
      child.stderr.once("error", () => resolve(output));
    });
    if (typeof stdinText === "string") writeStdin();
    const deadline = Date.now() + 300_000;
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        const tick = setInterval(() => {
          const allocationTimedOut =
            typeof stdinText === "function" && !stdinWritten && Date.now() > deadline - 285_000;
          if (job.cancelled || Date.now() > deadline || allocationTimedOut) {
            clearInterval(tick);
            child.kill();
            resolve(null);
          }
        }, 100);
        child.once("exit", (value) => {
          clearInterval(tick);
          resolve(value);
        });
      });
      const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
      if (job.cancelled) throw new Error("Connection cancelled");
      if (typeof stdinText === "function" && !stdinWritten)
        throw new Error("OpenSSH did not allocate the dynamic remote forwarding port. Use OpenSSH 7.6 or newer with AllowTcpForwarding enabled.");
      if (code !== 0) {
        const suffix = stderr.trim().slice(0, 4000);
        throw new Error(
          code === null && Date.now() > deadline
            ? "SSH setup timed out. Check the host's network connection and try again."
            : `SSH setup failed: ${suffix}`,
        );
      }
      return stdout;
    } finally {
      askpass.close();
    }
  }

  private async detectPlatform(target: string, port: number | null, job: SshJob): Promise<"unix" | "windows"> {
    job.message("Checking the remote machine…");
    const output = await this.runRemoteCommand(
      target,
      port,
      ["echo", "MONOCODE_PLATFORM", "$env:OS", "%OS%", "$OS"],
      "",
      job,
    );
    if (!output.includes("MONOCODE_PLATFORM"))
      throw new Error("Could not identify the remote shell. Use cmd.exe, PowerShell, or a Unix shell.");
    const marker = output.split("MONOCODE_PLATFORM").pop() ?? "";
    return /Windows_NT/i.test(marker) ? "windows" : "unix";
  }

  private bootstrapScript(
    platform: "unix" | "windows",
    upgrade = false,
    port = 3774,
    packageBase?: string,
  ): string {
    const embedded = this.hostPackages?.checksums() ?? {};
    const release = packageBase ?? `https://github.com/hardbeat920/monocode/releases/download/v${version}`;
    const unixChecksums = [
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64",
      "linux-x64",
    ]
      .map((target) => `${target}) EXPECTED=${shellQuote(embedded[target] ?? "")} ;;`)
      .join("\n    ");
    const windowsChecksums = ["win32-arm64", "win32-x64"]
      .map((target) => `'${target.toUpperCase()}' { $expected = '${embedded[target] ?? ""}' }`)
      .join("\n      ");
    if (platform === "unix") {
      const script = unixBootstrapTemplate
        .replace(/\r\n/g, "\n")
        .replace("@@VERSION@@", shellQuote(version))
        .replace("@@RELEASE@@", shellQuote(release))
        .replace("@@CHECKSUM_CASES@@", unixChecksums);
      return upgrade ? `MONOCODE_HOST_FORCE_UPGRADE=1\nMONOCODE_HOST_PORT=${port}\n${script}` : script;
    }
    const script = windowsBootstrapTemplate
      .replace("@@VERSION@@", powershellQuote(version))
      .replace("@@RELEASE@@", powershellQuote(release))
      .replace("@@CHECKSUM_CASES@@", windowsChecksums)
      .replace("@@ACL@@", windowsAcl);
    return upgrade
      ? `$env:MONOCODE_HOST_FORCE_UPGRADE = '1'\n$env:MONOCODE_HOST_PORT = '${port}'\n${script}`
      : script;
  }

  private pairingScript(platform: "unix" | "windows", name: string): string {
    const device = name.trim() || `AI-IDE on ${hostname()}`;
    if (platform === "unix")
      return `set -eu\n"$HOME/.monocode-host/bin/monocode-host" pair --name ${shellQuote(device)} --json\n`;
    return `$ErrorActionPreference = 'Stop'\n$base = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.monocode-host'\n$runtime = [IO.File]::ReadAllText((Join-Path $base 'runtime-path')).Trim()\n& (Join-Path $runtime 'node.exe') (Join-Path $runtime 'host.mjs') pair --name ${powershellQuote(device)} --json\nif ($LASTEXITCODE -ne 0) { throw 'Host pairing failed.' }\n`;
  }

  private powershellReader(): string {
    const script = "$env:PSModulePath = $PSHOME + '\\Modules;' + $env:PSModulePath; $ErrorActionPreference = 'Stop'; [Console]::InputEncoding = [Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); try { & ([ScriptBlock]::Create([Console]::In.ReadToEnd())) } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }";
    return Buffer.from(script, "utf16le").toString("base64");
  }

  private async runScript(
    target: string,
    port: number | null,
    platform: "unix" | "windows",
    script: string | ((remotePort: number) => string),
    job: SshJob,
    extraSshArgs: string[] = [],
  ): Promise<string> {
    if (platform === "windows")
      return this.runRemoteCommand(
        target,
        port,
        ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", this.powershellReader()],
        script,
        job,
        extraSshArgs,
      );
    return this.runRemoteCommand(target, port, ["sh", "-l", "-s"], script, job, extraSshArgs);
  }

  private parseLastJson<T>(output: string, label: string): T {
    const lines = output.trim().split(/\r?\n/).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index--) {
      try {
        return JSON.parse(lines[index]) as T;
      } catch {
        // bootstrap noise can precede the machine-readable line
      }
    }
    throw new Error(`Could not read ${label} from the remote host`);
  }

  private async runSshJob(
    job: SshJob,
    target: string,
    name: string,
    port: number | null,
    upgrade: boolean,
    existing?: StoredMachine,
  ): Promise<Machine> {
    const platform = await this.detectPlatform(target, port, job);
    job.message(upgrade ? "Updating AI-IDE Host…" : "Installing AI-IDE Host…");
    const remotePort = existing?.ssh?.remotePort ?? 3774;
    let packageJob: { port: number; nonce: string; close(): Promise<void> } | undefined;
    let packageBase: string | undefined;
    let packageForward: string[] = [];
    if (this.hostPackages) {
      packageJob = await this.hostPackages.startJobServer();
      packageForward = [
        "-R",
        `127.0.0.1:0:127.0.0.1:${packageJob.port}`,
      ];
    }
    const bootstrapInput =
      packageJob == null
        ? this.bootstrapScript(platform, upgrade, remotePort, packageBase)
        : (remotePackagePort: number) =>
            this.bootstrapScript(
              platform,
              upgrade,
              remotePort,
              `http://127.0.0.1:${remotePackagePort}/pkg/${packageJob!.nonce}`,
            );
    let bootstrap: string;
    try {
      bootstrap = await this.runScript(
        target,
        port,
        platform,
        bootstrapInput,
        job,
        packageForward,
      );
    } catch (error) {
      if (packageJob && /remote forwarding|forwarding failed|ExitOnForwardFailure/i.test(String(error)))
        throw new Error("This SSH server disabled remote TCP forwarding. Enable AllowTcpForwarding for this user or use an AI-IDE build reachable directly from the host.");
      throw error;
    } finally {
      await packageJob?.close();
    }
    const info = this.parseLastJson<{ port: number }>(bootstrap, "host state");
    if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535)
      throw new Error("The remote host returned an invalid port");
    job.message("Pairing this AI-IDE server…");
    const pairOutput = await this.runScript(
      target,
      port,
      platform,
      this.pairingScript(platform, name),
      job,
    );
    const pair = this.parseLastJson<{ token: string; environmentId: string }>(pairOutput, "device credential");
    if (!/^[\w-]{43}$/.test(pair.token) || !pair.environmentId)
      throw new Error("The remote host returned an invalid device credential");
    job.message("Opening the private SSH tunnel…");
    const machine: StoredMachine = {
      id: existing?.id ?? randomUUID(),
      name: name.trim().slice(0, 100) || target,
      endpoint: existing?.endpoint ?? "http://127.0.0.1:1",
      environmentId: pair.environmentId,
      token: pair.token,
      ssh: { target, port, remotePort: info.port },
    };
    await this.startTunnel(machine, true, job);
    machine.endpoint = this.tunnels.get(machine.id)!.endpoint;
    const publicValue = await this.upsert(machine);
    await this.request<{ protocolVersion: number }>(machine.id, "environment.describe", {});
    return publicValue;
  }

  private async freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (!port) throw new Error("Could not allocate a local SSH forward port");
    return port;
  }

  private cleanupTunnelSocket(tunnel: TunnelState): void {
    if (tunnel.cleaned) return;
    tunnel.cleaned = true;
    if (tunnel.socketDirectory) rmSync(tunnel.socketDirectory, { recursive: true, force: true });
  }

  private async startTunnel(machine: StoredMachine, interactive = false, job?: SshJob): Promise<TunnelState> {
    if (!machine.ssh) throw new Error("This connection does not use SSH");
    this.stopTunnel(machine.id);
    // Unix streamlocal forwarding avoids the reserve/close/rebind TCP race:
    // another local user cannot claim a socket inside this private directory.
    const useUnixSocket = process.platform !== "win32";
    let endpoint: string;
    let forward: string;
    let socketDirectory: string | undefined;
    let socketPath: string | undefined;
    let port: number | undefined;
    if (useUnixSocket) {
      socketDirectory = mkdtempSync(join(tmpdir(), "ai-id-ssh-"));
      socketPath = join(socketDirectory, "s");
      endpoint = `unix://${encodeURIComponent(socketPath)}`;
      forward = `${socketPath}:127.0.0.1:${machine.ssh.remotePort}`;
    } else {
      port = await this.freePort();
      endpoint = `http://127.0.0.1:${port}`;
      forward = `127.0.0.1:${port}:127.0.0.1:${machine.ssh.remotePort}`;
    }
    let closeAskpass: (() => void) | undefined;
    let env: NodeJS.ProcessEnv = {};
    if (interactive && job) {
      const askpass = await this.prepareAskpass(job);
      env = askpass.env;
      closeAskpass = askpass.close;
    }
    const state: TunnelState = {
      child: undefined as unknown as ChildProcess,
      endpoint,
      stderr: "",
      socketDirectory,
    };
    const child = spawn(
      "ssh",
      [
        ...sshArgs(machine.ssh.target, machine.ssh.port, interactive),
        "-N",
        "-L",
        forward,
        "--",
        machine.ssh.target,
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, ...env, LC_ALL: "C" },
      },
    );
    state.child = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      state.stderr = `${state.stderr}${chunk}`.slice(-8192);
    });
    child.once("exit", () => this.cleanupTunnelSocket(state));
    const deadline = Date.now() + (interactive ? 150_000 : 20_000);
    while (Date.now() < deadline) {
      if (job?.cancelled) {
        child.kill();
        this.cleanupTunnelSocket(state);
        closeAskpass?.();
        throw new Error("Connection cancelled");
      }
      if (child.exitCode !== null) {
        this.cleanupTunnelSocket(state);
        closeAskpass?.();
        throw new Error(`SSH connection failed: ${state.stderr.trim()}. Open Settings → Connections and reconnect to check access.`);
      }
      const connected = await new Promise<boolean>((resolve) => {
        const socket = socketPath
          ? net.connect({ path: socketPath })
          : netConnect(port!);
        socket.once("connect", () => {
          socket.end();
          resolve(true);
        });
        socket.once("error", () => resolve(false));
        socket.setTimeout(250, () => {
          socket.destroy();
          resolve(false);
        });
      });
      if (connected) {
        closeAskpass?.();
        this.tunnels.set(machine.id, state);
        return state;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    child.kill();
    this.cleanupTunnelSocket(state);
    closeAskpass?.();
    throw new Error("SSH timed out. Open Settings → Connections and reconnect to authenticate.");
  }

  private async tunnelEndpoint(machineId: string, machine: StoredMachine): Promise<string> {
    const existingTunnel = this.tunnels.get(machineId);
    if (existingTunnel && existingTunnel.child.exitCode === null)
      return existingTunnel.endpoint;
    const pending = this.reconnecting.get(machineId);
    if (pending) return pending;
    const task = this.startTunnel(machine)
      .then((tunnel) => tunnel.endpoint)
      .finally(() => {
        this.reconnecting.delete(machineId);
      });
    this.reconnecting.set(machineId, task);
    return task;
  }

  private stopTunnel(machineId: string): void {
    const tunnel = this.tunnels.get(machineId);
    if (!tunnel) return;
    tunnel.child.kill();
    this.cleanupTunnelSocket(tunnel);
    this.tunnels.delete(machineId);
  }

  async close(): Promise<void> {
    for (const job of this.jobs.values()) job.cancel();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.jobs.values()].map((job) => job.settled())),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 5_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    for (const id of [...this.tunnels.keys()]) this.stopTunnel(id);
  }
}

function netConnect(port: number) {
  return net.connect({ host: "127.0.0.1", port });
}

