import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import helperSource from "./pty-helper.py?raw";

/** Browser-mode terminal backend: real pseudo-terminals through a small
 * python3 helper (the only zero-native-dependency way to allocate a pty from
 * Node). Windows hosts report unsupported because python's pty module is
 * unix-only. */

type Emit = (event: string, payload: unknown) => void;

type PtyEntry = {
  child: ChildProcessWithoutNullStreams;
  exited: boolean;
};

const FRAME_DATA = 0;
const FRAME_RESIZE = 1;
const MAX_WRITE = 64 * 1024;

function frame(kind: number, payload: Buffer): Buffer {
  if (payload.length > 0xffff) throw new Error("Terminal write too large");
  const head = Buffer.from([
    kind,
    (payload.length >> 8) & 0xff,
    payload.length & 0xff,
  ]);
  return Buffer.concat([head, payload]);
}

let pythonPath: string | null | undefined;

/** Resolves a python3 interpreter once, or null when none exists. */
export function resolvePython(): string | null {
  if (pythonPath !== undefined) return pythonPath;
  for (const candidate of ["python3", "python"]) {
    try {
      const probe = spawnSync(candidate, ["-c", "import pty,fcntl,termios"], {
        stdio: "ignore",
        timeout: 10_000,
        windowsHide: true,
      });
      if (!probe.error && probe.status === 0) {
        pythonPath = candidate;
        return candidate;
      }
    } catch {
      /* try the next name */
    }
  }
  pythonPath = null;
  return null;
}

export class PtyManager {
  private terminals = new Map<string, PtyEntry>();
  private helperPath: string | null = null;

  constructor(private readonly emit: Emit) {}

  private async helper(): Promise<string> {
    if (this.helperPath) return this.helperPath;
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    // Unique per-process directory: a predictable shared-tmp path would let
    // another local user pre-seed the helper on multi-user machines.
    const { randomBytes } = await import("node:crypto");
    const dir = join(tmpdir(), `ai-ide-pty-${process.pid}-${randomBytes(6).toString("hex")}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "pty-helper.py");
    await writeFile(path, helperSource, { mode: 0o700 });
    this.helperPath = path;
    return path;
  }

  private unsupported(): Error {
    return new Error(
      process.platform === "win32"
        ? "Terminal is not supported on Windows hosts yet"
        : "Terminal needs python3 installed on this machine",
    );
  }

  async spawn(id: string, cwd: string, cols: number, rows: number): Promise<void> {
    if (process.platform === "win32" || !resolvePython()) throw this.unsupported();
    if (this.terminals.has(id)) return;
    const python = resolvePython()!;
    const helper = await this.helper();
    const child = spawn(
      python,
      [helper, String(Math.max(1, cols | 0)), String(Math.max(1, rows | 0)), cwd || "/"],
      { stdio: ["pipe", "pipe", "pipe"], detached: true },
    );
    const entry: PtyEntry = { child, exited: false };
    this.terminals.set(id, entry);
    child.stderr.on("data", () => {
      // Helper diagnostics are not terminal output; drain so the pipe never
      // fills and stalls the helper.
    });
    child.stdout.on("data", (chunk: Buffer) => {
      this.emit("pty-data", { id, data: chunk.toString("base64") });
    });
    child.on("error", () => {
      if (!entry.exited) {
        entry.exited = true;
        this.terminals.delete(id);
        this.emit("pty-exit", { id, code: null });
      }
    });
    child.on("exit", (code) => {
      if (!entry.exited) {
        entry.exited = true;
        this.terminals.delete(id);
        this.emit("pty-exit", { id, code });
      }
    });
  }

  write(id: string, data: string): void {
    const entry = this.terminals.get(id);
    if (!entry) return;
    const payload = Buffer.from(data, "utf8");
    for (let offset = 0; offset < payload.length; offset += MAX_WRITE) {
      const slice = payload.subarray(offset, Math.min(payload.length, offset + MAX_WRITE));
      try {
        entry.child.stdin.write(frame(FRAME_DATA, slice));
      } catch {
        /* the terminal is exiting */
      }
    }
    if (payload.length === 0) return;
  }

  resize(id: string, cols: number, rows: number): void {
    const entry = this.terminals.get(id);
    if (!entry) return;
    const r = Math.max(1, Math.min(0xffff, rows | 0));
    const c = Math.max(1, Math.min(0xffff, cols | 0));
    try {
      entry.child.stdin.write(
        frame(FRAME_RESIZE, Buffer.from([(r >> 8) & 0xff, r & 0xff, (c >> 8) & 0xff, c & 0xff])),
      );
    } catch {
      /* the terminal is exiting */
    }
  }

  status(id: string): { foreground: string | null } {
    void id;
    // The helper does not query the pty's foreground process group; null
    // means "unknown", which the terminal UI treats as safe to close.
    return { foreground: null };
  }

  kill(id: string): void {
    const entry = this.terminals.get(id);
    if (!entry) return;
    this.terminals.delete(id);
    entry.exited = true;
    this.terminate(entry);
  }

  killAll(): void {
    for (const [id, entry] of [...this.terminals]) {
      this.terminals.delete(id);
      entry.exited = true;
      this.terminate(entry);
    }
  }

  private terminate(entry: PtyEntry): void {
    try {
      // detached: the helper leads its own process group, so the shell and
      // anything it spawned receive the signal together.
      if (entry.child.pid) process.kill(-entry.child.pid, "SIGTERM");
    } catch {
      try {
        entry.child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }
  }
}
