import { invoke, isTauri } from "@tauri-apps/api/core";
import type { WindowTransferPayload } from "./windowTransfer";

let transferPromise: Promise<WindowTransferPayload | null> | null = null;

/** One take per webview — safe under React StrictMode double-mount. */
export function loadWindowTransfer(): Promise<WindowTransferPayload | null> {
  if (!transferPromise) {
    if (typeof isTauri === "function" && !isTauri()) {
      transferPromise = Promise.resolve(null);
      return transferPromise;
    }
    transferPromise = invoke<string | null>("take_window_transfer")
      .then((raw) =>
        raw ? (JSON.parse(raw) as WindowTransferPayload) : null,
      )
      .catch(() => null);
  }
  return transferPromise;
}
