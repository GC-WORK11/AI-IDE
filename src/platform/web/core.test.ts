// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

it("batches simultaneous unknown commands into one server request", async () => {
  const requests: { path: string; body: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    requests.push({ path, body });
    const parsed = JSON.parse(body) as {
      requests?: { command: string }[];
      command?: string;
    };
    const results = parsed.requests
      ? parsed.requests.map(({ command }) => ({ result: command }))
      : undefined;
    return new Response(JSON.stringify({ result: results }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }));
  const { invoke } = await import("./core");
  const [first, second] = await Promise.all([
    invoke<string>("git_github_status"),
    invoke<string>("git_branches"),
  ]);
  expect(first).toBe("git_github_status");
  expect(second).toBe("git_branches");
  expect(requests).toHaveLength(1);
  expect(requests[0].path).toBe("/web/invoke-batch");
  expect(JSON.parse(requests[0].body).requests.map((row: {command:string}) => row.command)).toEqual([
    "git_github_status",
    "git_branches",
  ]);
});

it("keeps large payloads on the singleton invoke path", async () => {
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    requests.push(path);
    return new Response(JSON.stringify({ result: true }), { status: 200 });
  }));
  const { invoke } = await import("./core");
  await invoke("large_test_command", { payload: "x".repeat(300 * 1024) });
  expect(requests).toEqual(["/web/invoke"]);
});
