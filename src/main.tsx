import React, { useLayoutEffect } from "react";
import ReactDOM from "react-dom/client";
// TEMPORARY: remove with src/debugMonoScroll.ts.
if (import.meta.env.DEV) void import("./debugMonoScroll");
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  activateWindowAppearance,
  initAppearance,
} from "./features/settings/model/appearance";
import { initSounds } from "./features/settings/model/sounds";
import {
  abortQuit,
  askQuitConfirmation,
  commitQuit,
  loadBootWorkspace,
  reportQuitPoll,
} from "./app/model/appLifecycle";
import { homeDir } from "./platform/tauri/fs";
import { setHomeDir } from "./shared/lib/paths";
import { installNativeContextMenuGuard } from "./shared/lib/nativeContextMenu";
import { consumeInstalledUpdate } from "./app/model/updateNotice";
import { initializeProviderBinaryPaths } from "./features/providers/model/providerBinaryPaths";
// Lets file commands reach a connected machine for `remote://` paths.
import "./features/connections/model/remoteCommands";
import "./styles/index.css";
import { isTauri } from "@tauri-apps/api/core";

performance.mark("monocode:bootstrap");
// Let local boot IPC overlap loading/evaluating the workspace UI.
const appLoaded = import("./app/App");

initAppearance();
initSounds();
installNativeContextMenuGuard();
// Prime the real home directory before the first render so every `~/` file
// reference resolves consistently. The IPC call is local and failures remain
// best-effort, falling back to inference from a session's cwd.
const browserHosted = typeof isTauri === "function" && !isTauri();
if (browserHosted) {
  window.addEventListener("vite:preloadError", (event) => {
    event.preventDefault();
    window.location.reload();
  });
}
const primeHomeDir = () => homeDir().then(setHomeDir).catch(() => {});
if (browserHosted) void primeHomeDir();
// Browser project paths are host-qualified; a late local home answer must not
// hold back the first workspace paint.
const homeDirPrimed = browserHosted ? Promise.resolve() : primeHomeDir();
// Browser-hosted remote sessions execute through the embedded host, so the
// renderer does not need local provider CLI paths before first paint.
const providerBinaryPathsPrimed = browserHosted
  ? Promise.resolve()
  : initializeProviderBinaryPaths().catch(() => undefined);

function dismissBootSplash() {
  const splash = document.getElementById("boot-splash");
  if (!splash || splash.dataset.dismissed === "1") return;
  splash.dataset.dismissed = "1";
  const fade = () => {
    activateWindowAppearance();
    splash.classList.add("boot-splash-out");
    window.setTimeout(() => {
      splash.remove();
      performance.mark("monocode:ui-ready");
      performance.measure("monocode:navigation-to-ui", {
        start: 0,
        end: "monocode:ui-ready",
      });
    }, 180);
  };
  // useLayoutEffect runs before paint. Two frames later the app is on
  // screen, so the fade reveals UI instead of the desktop blur. Hidden tabs
  // get no animation frames at all — a pairing link opened in the background
  // would otherwise mount the whole app behind an opaque splash forever, so
  // they take the timer path and the frame path guards against double-firing.
  let faded = false;
  const fadeOnce = () => {
    if (faded) return;
    faded = true;
    fade();
  };
  if (document.visibilityState === "hidden") {
    window.setTimeout(fadeOnce, 120);
  } else {
    requestAnimationFrame(() => {
      requestAnimationFrame(fadeOnce);
    });
  }
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState === "visible") fadeOnce();
    },
    { once: true },
  );
}

function BootGate({ children }: { children: React.ReactNode }) {
  useLayoutEffect(() => {
    dismissBootSplash();
  }, []);
  return children;
}

void listen<number>("quit_poll", (event) => {
  void reportQuitPoll(event.payload);
});
// Scoped to this window on purpose: a global `listen` is registered as `Any`,
// which Tauri matches for every event regardless of the emitter's target, so
// one dialog would become one per window.
void getCurrentWebviewWindow().listen<{ id: number; inFlight: number }>(
  "quit_confirm",
  (event) => {
    void askQuitConfirmation(event.payload.id, event.payload.inFlight);
  },
);
void listen<number>("quit_commit", (event) => {
  void commitQuit(event.payload);
});
void listen("quit_aborted", () => {
  abortQuit();
});

void Promise.all([
  homeDirPrimed,
  providerBinaryPathsPrimed,
  loadBootWorkspace(),
  appLoaded,
]).then(
  ([
    ,
    ,
    { windowTransfer, resumed, history, historyCwd },
    { default: App },
  ]) => {
    performance.mark("monocode:workspace-ready");
    const installedUpdate = windowTransfer ? null : consumeInstalledUpdate();
    
// Mobile hamburger: real wired state on documentElement, phone widths only.
// Tapping the button or the scrim toggles the rail overlay; selecting a
// project inside the rail closes it again.
if (window.matchMedia("(max-width: 700px)").matches) {
  const burger = document.createElement("button");
  burger.className = "mobile-hamburger";
  burger.setAttribute("aria-label", "Open projects");
  burger.innerHTML =
    '<svg viewBox="0 0 20 20" fill="none" stroke-width="1.8" stroke-linecap="round"><path d="M3 5h14M3 10h14M3 15h14"/></svg>';
  const scrim = document.createElement("div");
  scrim.className = "mobile-rail-scrim";
  const toggle = (open: boolean) => {
    document.documentElement.classList.toggle("mobile-rail-open", open);
  };
  burger.addEventListener("click", () => {
    // The app's own navigation surface is the header sidebar toggle — the
    // rail overlay targets whatever mechanism the layout actually renders
    // at this width rather than a phantom desktop element.
    const appToggle = document.querySelector(
      'button[aria-label^="Toggle Sidebar"]',
    ) as HTMLButtonElement | null;
    if (appToggle) {
      appToggle.click();
      toggle(true);
    } else {
      toggle(!document.documentElement.classList.contains("mobile-rail-open"));
    }
  });
  scrim.addEventListener("click", () => toggle(false));
  document.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (
      document.documentElement.classList.contains("mobile-rail-open") &&
      target.closest('nav[aria-label="Projects"] button') &&
      !target.closest('[aria-label="Toggle Projects"]')
    ) {
      toggle(false);
    }
  });
  document.body.appendChild(scrim);
  document.body.appendChild(burger);
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <BootGate>
          <App
            windowTransfer={windowTransfer}
            resumed={resumed}
            installedUpdate={installedUpdate}
            history={history}
            historyCwd={historyCwd}
          />
        </BootGate>
      </React.StrictMode>,
    );
  },
);
