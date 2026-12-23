import { spawn } from "node:child_process";
import { delimiter } from "node:path";
import { homedir, userInfo } from "node:os";


const LOGIN_SHELL_TIMEOUT_MS = 5_000;
const LOGIN_SHELL_KEYS = new Set([
  "PATH",
  "AI_GATEWAY_API_KEY",
  "FX_AI_GATEWAY_API_KEY",
  "VERCEL_OIDC_TOKEN",
  "XAI_API_KEY",
  "GROK_CODE_XAI_API_KEY",
]);

type LoginShellEnvironment = Partial<Record<string, string>>;

let cached: Promise<LoginShellEnvironment> | undefined;

function parsePrintenv(output: string): LoginShellEnvironment {
  const environment: LoginShellEnvironment = {};
  for (const line of output.split(/\r?\n/)) {
    const equals = line.indexOf("=");
    if (equals <= 0) continue;
    const key = line.slice(0, equals);
    const value = line.slice(equals + 1);
    if (LOGIN_SHELL_KEYS.has(key) && value) environment[key] = value;
  }
  return environment;
}

function windowsEnvironment(): LoginShellEnvironment {
  const environment: LoginShellEnvironment = {};
  for (const key of LOGIN_SHELL_KEYS) {
    const value = process.env[key];
    if (value) environment[key] = value;
  }
  return environment;
}

function unixEnvironment(): Promise<LoginShellEnvironment> {
  const shell =
    process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  return new Promise((resolve) => {
    const child = spawn(shell, ["-lic", "printenv"], {
      stdio: ["ignore", "pipe", "ignore"],
      detached: true,
      windowsHide: true,
    });
    let stdout = Buffer.alloc(0);
    let settled = false;
    const finish = (environment: LoginShellEnvironment) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(environment);
    };
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch { /* already exited */ }
      }
    };
    const timer = setTimeout(() => {
      kill();
      finish({});
    }, LOGIN_SHELL_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 1024 * 1024) stdout = Buffer.concat([stdout, chunk]);
    });
    child.once("error", () => finish({}));
    child.once("close", (code) => {
      finish(code === 0 ? parsePrintenv(stdout.toString("utf8")) : {});
    });
  });
}

/** Cached interactive login-shell environment. `-lic` is deliberate: zsh and
 * version managers initialize nvm/fnm/mise/volta only for interactive shells. */
export function loginShellEnvironment(): Promise<LoginShellEnvironment> {
  cached ??= process.platform === "win32"
    ? Promise.resolve(windowsEnvironment())
    : unixEnvironment();
  return cached;
}

export function resetLoginShellEnvironmentForTest(): void {
  cached = undefined;
}

function prependPath(loginPath: string | undefined, existingPath: string | undefined): string | undefined {
  if (!loginPath) return existingPath;
  if (!existingPath) return loginPath;
  return [...new Set([...loginPath.split(delimiter), ...existingPath.split(delimiter)])]
    .filter(Boolean)
    .join(delimiter);
}

/** PATH as the user's terminal sees it first, then the service process PATH. */
export async function providerSearchPath(): Promise<string | undefined> {
  const login = await loginShellEnvironment();
  return prependPath(login.PATH, process.env.PATH);
}

/** Runtime environment for a provider child. API keys are copied only to the
 * provider family that consumes them, never indiscriminately to every CLI. */
export async function providerChildEnvironment(provider: unknown): Promise<NodeJS.ProcessEnv> {
  const login = await loginShellEnvironment();
  const environment: NodeJS.ProcessEnv = { ...process.env };
  const path = prependPath(login.PATH, process.env.PATH);
  if (path) environment.PATH = path;
  try {
    const identity = userInfo();
    environment.HOME ||= identity.homedir || homedir();
    environment.USER ||= identity.username;
    environment.LOGNAME ||= identity.username;
    if ("shell" in identity && typeof identity.shell === "string")
      environment.SHELL ||= identity.shell;
  } catch {
    environment.HOME ||= homedir();
  }
  environment.LANG ||= "en_US.UTF-8";
  const copyMissing = (keys: string[]) => {
    for (const key of keys) {
      if (!environment[key] && login[key]) environment[key] = login[key];
    }
  };
  if (provider === "fx")
    copyMissing(["AI_GATEWAY_API_KEY", "FX_AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"]);
  if (provider === "grok") copyMissing(["XAI_API_KEY", "GROK_CODE_XAI_API_KEY"]);
  return environment;
}
