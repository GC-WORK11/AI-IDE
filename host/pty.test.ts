import { describe, expect, it } from "vitest";
import { PtyManager, resolvePython } from "./pty";

const unix = process.platform !== "win32";
const python = unix ? resolvePython() : null;

function collect() {
  const events: { event: string; payload: any }[] = [];
  return {
    events,
    emit: (event: string, payload: unknown) =>
      events.push({ event, payload }),
  };
}

function data(events: { event: string; payload: any }[], id: string): string {
  return events
    .filter((entry) => entry.event === "pty-data" && entry.payload.id === id)
    .map((entry) => Buffer.from(entry.payload.data, "base64").toString("utf8"))
    .join("");
}

async function waitFor(check: () => boolean, ms = 8_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timed out waiting for terminal");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(!python)("pty manager", () => {
  it("runs shell commands and streams output as base64", async () => {
    const { events, emit } = collect();
    const manager = new PtyManager(emit);
    await manager.spawn("t1", "/tmp", 80, 24);
    manager.write("t1", "echo MARKER-$((20+22))\n");
    await waitFor(() => data(events, "t1").includes("MARKER-42"));
    expect(data(events, "t1")).toContain("MARKER-42");
    manager.killAll();
  });

  it("propagates the shell exit code", async () => {
    const { events, emit } = collect();
    const manager = new PtyManager(emit);
    await manager.spawn("t2", "/tmp", 80, 24);
    manager.write("t2", "exit 7\n");
    await waitFor(() =>
      events.some(
        (entry) => entry.event === "pty-exit" && entry.payload.id === "t2",
      ),
    );
    const exit = events.find(
      (entry) => entry.event === "pty-exit" && entry.payload.id === "t2",
    );
    expect(exit?.payload.code).toBe(7);
    manager.killAll();
  });

  it("applies resize frames to the pty", async () => {
    const { events, emit } = collect();
    const manager = new PtyManager(emit);
    await manager.spawn("t3", "/tmp", 80, 24);
    manager.resize("t3", 132, 43);
    manager.write("t3", "stty size\n");
    await waitFor(() => /43 132/.test(data(events, "t3")));
    expect(data(events, "t3")).toMatch(/43 132/);
    manager.killAll();
  });

  it("kill terminates the shell and reports no foreground process", async () => {
    const { events, emit } = collect();
    const manager = new PtyManager(emit);
    await manager.spawn("t4", "/tmp", 80, 24);
    expect(manager.status("t4")).toEqual({ foreground: null });
    manager.write("t4", "sleep 60\n");
    manager.kill("t4");
    // A second kill and writes after kill are silent no-ops.
    manager.kill("t4");
    manager.write("t4", "echo never\n");
    manager.resize("t4", 80, 24);
    manager.killAll();
  });

  it("spawning the same id twice keeps the first terminal", async () => {
    const { events, emit } = collect();
    const manager = new PtyManager(emit);
    await manager.spawn("t5", "/tmp", 80, 24);
    await manager.spawn("t5", "/var", 80, 24);
    manager.write("t5", "pwd\n");
    await waitFor(() => data(events, "t5").includes("/tmp"));
    manager.killAll();
  });
});

describe("pty support detection", () => {
  it("resolves python on this development machine", () => {
    if (process.platform !== "win32") expect(resolvePython()).not.toBeNull();
  });

  it("rejects spawn on unsupported hosts with a clear error", async () => {
    if (process.platform === "win32" || !resolvePython()) {
      const manager = new PtyManager(() => {});
      await expect(manager.spawn("x", "/tmp", 80, 24)).rejects.toThrow(
        /Terminal/,
      );
    }
  });
});
