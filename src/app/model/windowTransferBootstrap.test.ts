// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => true),
}));

vi.mock("@tauri-apps/api/core", () => core);

beforeEach(() => {
  vi.resetModules();
  core.invoke.mockReset();
  core.invoke.mockResolvedValue(null);
  core.isTauri.mockReset();
  core.isTauri.mockReturnValue(true);
});

it("does not probe desktop window transfer state in a browser", async () => {
  core.isTauri.mockReturnValue(false);
  const { loadWindowTransfer } = await import("./windowTransferBootstrap");
  await expect(loadWindowTransfer()).resolves.toBeNull();
  expect(core.invoke).not.toHaveBeenCalled();
});

it("keeps the desktop transfer probe", async () => {
  const { loadWindowTransfer } = await import("./windowTransferBootstrap");
  await expect(loadWindowTransfer()).resolves.toBeNull();
  expect(core.invoke).toHaveBeenCalledWith("take_window_transfer");
});
