import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import helperSource from "./pty-helper.py?raw";

/** Browser-mode terminal backend: real pseudo-terminals through a small
 * python3 helper (the only zero-native-dependency way to allocate a pty from
 * Node). Windows hosts report unsupported because python's pty module is
 * unix-only. */

type Emit = (event: string, payload: unknown) => void;

type PtyEntry = {
  child: ChildProcessWithoutNullStreams;
  exited: boolean;
  queue?: Promise<void>;
  shellPid?: number;
  stderrTail: string;
};

const FRAME_DATA = 0;
const FRAME_RESIZE = 1;
const MAX_WRITE = 0xffff;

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
    process.once("exit", () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* the tmp janitor reaps it either way */
      }
    });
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
    const entry: PtyEntry = { child, exited: false, stderrTail: "" };
    this.terminals.set(id, entry);
    // Data and exit are only emitted while this exact entry is the live one
    // for its id, so a stale helper can never contaminate a respawn.
    const live = () => this.terminals.get(id) === entry && !entry.exited;
    child.stderr.on("data", (chunk: Buffer) => {
      entry.stderrTail = (entry.stderrTail + chunk.toString("utf8")).slice(-4096);
      const match = entry.stderrTail.match(/PID (\d+)/);
      if (match) entry.shellPid = Number(match[1]);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (live()) this.emit("pty-data", { id, data: chunk.toString("base64") });
    });
    // "close" fires after stdout flushed its final chunks, so the exit marker
    // can never overtake terminal output; "error" covers spawn failure.
    const finish = (code: number | null) => {
      if (this.terminals.get(id) !== entry || entry.exited) return;
      entry.exited = true;
      this.terminals.delete(id);
      this.emit("pty-exit", { id, code });
    };
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  }

  write(id: string, data: string): void {
    const payload = Buffer.from(data, "utf8");
    if (payload.length === 0) return;
    const frames: Buffer[] = [];
    for (let offset = 0; offset < payload.length; offset += MAX_WRITE) {
      frames.push(frame(FRAME_DATA, payload.subarray(offset, Math.min(payload.length, offset + MAX_WRITE))));
    }
    this.enqueue(id, frames);
  }

  resize(id: string, cols: number, rows: number): void {
    const r = Math.max(1, Math.min(0xffff, rows | 0));
    const c = Math.max(1, Math.min(0xffff, cols | 0));
    this.enqueue(id, [
      frame(FRAME_RESIZE, Buffer.from([(r >> 8) & 0xff, r & 0xff, (c >> 8) & 0xff, c & 0xff])),
    ]);
  }

  /** Frames for one terminal leave in invocation order even when callers are
   * concurrent HTTP requests: writes chain onto the per-entry flush promise. */
  private enqueue(id: string, frames: Buffer[]): void {
    const entry = this.terminals.get(id);
    if (!entry) return;
    entry.queue = (entry.queue ?? Promise.resolve()).then(
      () =>
        new Promise<void>((resolve) => {
          if (this.terminals.get(id) !== entry) return resolve();
          const writeNext = (index: number) => {
            if (index >= frames.length || this.terminals.get(id) !== entry) return resolve();
            let accepted = true;
            try {
              accepted = entry.child.stdin.write(frames[index], () => undefined);
            } catch {
              return resolve();
            }
            if (accepted) writeNext(index + 1);
            else entry.child.stdin.once("drain", () => writeNext(index + 1));
          };
          writeNext(0);
        }),
    );
  }

  status(id: string): { foreground: string | null } {
    const entry = this.terminals.get(id);
    if (!entry?.shellPid) return { foreground: null };
    // Linux /proc: the shell's controlling-terminal foreground process group
    // is field 8 after the closing parenthesis of comm in stat. When it is
    // the shell's own group the terminal sits at a prompt (null); anything
    // else is a running command the user probably does not want to lose.
    try {
      const stat = readFileSync(`/proc/${entry.shellPid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close < 0) return { foreground: null };
      const fields = stat.slice(close + 2).split(" ");
      // fields[0] is state (field 3); tpgid is field 8 → index 5.
      const pgrp = Number(fields[2]);
      const tpgid = Number(fields[5]);
      if (!tpgid || tpgid === pgrp) return { foreground: null };
      const comm = readFileSync(`/proc/${tpgid}/comm`, "utf8").trim();
      return { foreground: comm || null };
    } catch {
      return { foreground: null };
    }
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
    const signal = (kind: NodeJS.Signals) => {
      try {
        // detached: the helper leads its own process group, so the shell and
        // anything it spawned receive the signal together.
        if (entry.child.pid) process.kill(-entry.child.pid, kind);
        else entry.child.kill(kind);
      } catch {
        try {
          entry.child.kill(kind);
        } catch {
          /* already gone */
        }
      }
    };
    signal("SIGTERM");
    // A foreground program can ignore the helper's forwarded SIGHUP; nothing
    // ignores SIGKILL, so escalate instead of leaking the process tree.
    const timer = setTimeout(() => signal("SIGKILL"), 2_000);
    timer.unref?.();
    entry.child.once("close", () => clearTimeout(timer));
  }
}
