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
    
// Mobile drawer behavior: the app's own header toggle is the hamburger and
// already mounts/unmounts the session sidebar. What phone layout needs is
// drawer presentation around that existing machinery — a scrim behind the
// sidebar while it is open, tap-outside-to-close, and auto-close when the
// user picks something inside the drawer. A MutationObserver follows the
// sidebar's presence so no React internals are touched.
if (window.matchMedia("(max-width: 700px)").matches) {
  const scrim = document.createElement("div");
  scrim.className = "mobile-drawer-scrim";
  // The scrim must share the app's stacking context — appended to <body> it
  // z-fights the whole app root and ends up eating every tap on the screen.
  // Attaching inside the app root keeps z-index comparisons local and correct.
  const scrimParent = () =>
    (document.getElementById("root") as HTMLElement | null) ?? document.body;
  let scrimAttached = false;
  const sidebarOpen = () =>
    !!document.querySelector(".inset-rail-host aside");
  const closeDrawer = () => {
    const appToggle = document.querySelector(
      'button[aria-label^="Toggle Sidebar"]',
    ) as HTMLButtonElement | null;
    if (sidebarOpen() && appToggle) appToggle.click();
  };
  const syncScrim = () => {
    const open = sidebarOpen();
    if (open && !scrimAttached) {
      scrimParent().appendChild(scrim);
      scrimAttached = true;
      requestAnimationFrame(() => scrim.classList.add("visible"));
    } else if (!open && scrimAttached) {
      scrim.classList.remove("visible");
      const node = scrim;
      window.setTimeout(() => node.remove(), 220);
      scrimAttached = false;
    }
  };
  const drawerClose = document.createElement("button");
  drawerClose.className = "mobile-drawer-close";
  drawerClose.setAttribute("aria-label", "Close sidebar");
  drawerClose.innerHTML =
    '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
  drawerClose.addEventListener("click", closeDrawer);
  let closeAttached = false;
  const syncClose = () => {
    // The rail host div exists whether or not the drawer is open — the aside
    // is what unmounts. Gating on the host alone would pin the close button
    // over the hamburger permanently and eat its taps.
    const host = document.querySelector(".inset-rail-host:has(aside)");
    if (host && !closeAttached) {
      host.appendChild(drawerClose);
      closeAttached = true;
    } else if (!host && closeAttached) {
      drawerClose.remove();
      closeAttached = false;
    }
  };
  scrim.addEventListener("click", closeDrawer);
  // Standard mobile behavior: tapping a session thread navigates AND closes
  // the drawer — otherwise the overlay hides the result and the tap feels
  // dead. Only session rows trigger this; sidebar buttons must not.
  document.addEventListener(
    "click",
    (event) => {
      const row = (event.target as HTMLElement | null)?.closest?.(
        ".inset-rail-host aside li div[tabindex]",
      );
      if (row) window.setTimeout(closeDrawer, 120);
    },
    true,
  );
  new MutationObserver(() => { syncScrim(); syncClose(); }).observe(document.body, {
    childList: true,
    subtree: true,
  });
  syncScrim();
  syncClose();
}

// First-run onboarding: one small card, three facts, one action. Shown once
// per device after pairing — the folder picker already auto-surfaces, this
// explains what the user is looking at instead of dropping them into a
// dense IDE cold.
if (!localStorage.getItem("ai-id.onboarded")) {
  const showOnboarding = () => {
    if (localStorage.getItem("ai-id.onboarded")) return;
    if (!document.querySelector("textarea")) {
      window.setTimeout(showOnboarding, 1500);
      return;
    }
    localStorage.setItem("ai-id.onboarded", "1");
    const card = document.createElement("div");
    card.className = "ai-id-onboarding";
    card.innerHTML = `
      <div class="ai-id-onboarding-card">
        <div class="ai-id-onboarding-title">Welcome to AI-IDE</div>
        <div class="ai-id-onboarding-steps">
          <div><b>1.</b> Open a folder — your files, terminal and editor live there</div>
          <div><b>2.</b> Ask the composer anything — it works on your machine</div>
          <div><b>3.</b> On phone, the top-left button opens your chats and projects</div>
        </div>
        <button class="ai-id-onboarding-go" type="button">Get started</button>
      </div>`;
    card.querySelector(".ai-id-onboarding-go")!.addEventListener("click", () => {
      card.classList.add("leaving");
      window.setTimeout(() => card.remove(), 260);
    });
    document.body.appendChild(card);
  };
  window.setTimeout(showOnboarding, 2500);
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
