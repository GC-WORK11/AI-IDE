export type InvokeArgs = Record<string, unknown>;
export type InvokeOptions = unknown;

const STORE_PREFIX = "ai-id.local-command.";

const PAIR_CONNECT_KEY = "ai-id.pair.connect";
const PAIR_TOKEN_KEY = "ai-id.pair.token";
// Endpoint and token are one credential: stored as a single JSON document so
// no interleaving of writes — across tabs or a crash mid-pairing — can ever
// mix one machine's endpoint with another machine's token. The split legacy
// keys migrate into the document on first read and are then removed.
const PAIR_KEY = "ai-id.pair";

function readPair(): { endpoint: string; token: string } | null {
  try {
    const raw = localStorage.getItem(PAIR_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { endpoint?: unknown; token?: unknown };
      if (typeof parsed.endpoint === "string" && typeof parsed.token === "string" && parsed.endpoint && parsed.token) {
        return { endpoint: parsed.endpoint, token: parsed.token };
      }
    }
    const endpoint = localStorage.getItem(PAIR_CONNECT_KEY);
    const token = localStorage.getItem(PAIR_TOKEN_KEY);
    if (endpoint && token) {
      const migrated = { endpoint, token };
      localStorage.setItem(PAIR_KEY, JSON.stringify(migrated));
      localStorage.removeItem(PAIR_CONNECT_KEY);
      localStorage.removeItem(PAIR_TOKEN_KEY);
      return migrated;
    }
  } catch {
    // storage unavailable or corrupt — treated as unpaired
  }
  return null;
}

function writePair(endpoint: string, token: string): void {
  localStorage.setItem(PAIR_KEY, JSON.stringify({ endpoint, token }));
  localStorage.removeItem(PAIR_CONNECT_KEY);
  localStorage.removeItem(PAIR_TOKEN_KEY);
}

function clearPair(): void {
  localStorage.removeItem(PAIR_KEY);
  localStorage.removeItem(PAIR_CONNECT_KEY);
  localStorage.removeItem(PAIR_TOKEN_KEY);
}
let pairingRedemption: Promise<void> = Promise.resolve();
let pairBootstrap: Promise<void> = Promise.resolve();

if (typeof window !== "undefined" && typeof window.location !== "undefined") {
  try {
    const params = new URLSearchParams(window.location.search);
    const connect = params.get("connect");
    const fragmentTokenRaw = /(?:^|[#&])access=([^&]+)/.exec(window.location.hash)?.[1];
    const fragmentToken = fragmentTokenRaw ? decodeURIComponent(fragmentTokenRaw) : undefined;
    // Strip before anything else, synchronously: the one-time secret must
    // not linger in the address bar, history, screenshots, or sync no matter
    // what the pairing flow does next. The values already live in memory.
    if (connect || fragmentTokenRaw) {
      const cleaned = new URL(window.location.href);
      cleaned.searchParams.delete("connect");
      cleaned.hash = "";
      history.replaceState(null, "", cleaned.pathname + cleaned.search);
    }
    if (connect) {
      // Endpoint and key bind atomically — but nothing existing is destroyed
      // up front: a dead or malformed link must never take a working pairing
      // down with it. The new secret redeems first, the operator confirms a
      // host change explicitly, and only then does the stored pair replace.
      let endpoint: string | null = null;
      try {
        const parsed = new URL(connect);
        const loopback =
          parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
        const canonical =
          !parsed.username &&
          !parsed.password &&
          !parsed.search &&
          !parsed.hash &&
          (parsed.pathname === "/" || parsed.pathname === "") &&
          (parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback));
        if (canonical) endpoint = parsed.origin;
      } catch {
        endpoint = null;
      }
      if (fragmentToken && endpoint) {
        pairingRedemption = (async () => {
          try {
            // Confirm BEFORE redeeming: the secret is single-use, so a
            // redemption the user then cancels would burn it — an interrupted
            // or accidental dialog must leave the link openable again.
            const previousEndpoint = readPair()?.endpoint ?? null;
            if (previousEndpoint && previousEndpoint !== endpoint) {
              let previousHost = previousEndpoint;
              let nextHost = endpoint;
              try {
                previousHost = new URL(previousEndpoint).host;
                nextHost = new URL(endpoint).host;
              } catch {
                // keep raw values
              }
              // A retarget replaces which machine this browser drives: it
              // must never happen silently, or a crafted link would turn the
              // trusted UI into a phishing shell on somebody else's machine.
              const approved = window.confirm(
                `Connect to a different machine?\n\nCurrently paired: ${previousHost}\nNew machine: ${nextHost}\n\nThis hands control of this browser session to the new machine and signs out of the current one. Continue only if you expected a new pairing QR or link from a machine you administer.`,
              );
              if (!approved) return;
            }
            let response: Response | null = null;
            // Network failures here are usually transient — a just-opened
            // tunnel's DNS edge propagation lags the process by tens of
            // seconds — while the secret stays valid for minutes. Retry the
            // transport, never an HTTP answer: a 401 means the secret is
            // burned or wrong and retrying cannot change that.
            for (let attempt = 0; attempt < 10; attempt++) {
              const controller = new AbortController();
              const redemptionTimeout = setTimeout(() => controller.abort(), 8_000);
              try {
                response = await fetch(`${endpoint}/web/pair/redeem`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", "X-AI-ID-Request": "1" },
                  body: JSON.stringify({ secret: fragmentToken }),
                  signal: controller.signal,
                });
                break;
              } catch (reason) {
                if (attempt === 9) throw reason;
                await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000 + attempt * 1_000));
              } finally {
                clearTimeout(redemptionTimeout);
              }
            }
            if (!response || !response.ok) return;
            const value = (await response.json()) as { deviceToken?: string };
            if (typeof value.deviceToken !== "string" || value.deviceToken.length === 0) return;
            // The credential being replaced stays valid for anyone who copied
            // it unless the server forgets it: revoke before letting go. This
            // is best-effort — a dead endpoint cannot be told, and the token
            // dies with it anyway.
            const retiring = readPair();
            if (retiring) {
              void fetch(`${retiring.endpoint}/web/logout`, {
                method: "POST",
                headers: { authorization: `Bearer ${retiring.token}`, "X-AI-ID-Request": "1" },
              }).catch(() => undefined);
            }
            writePair(endpoint, value.deviceToken);
            // The event stream is still open against the machine we just
            // left: until it closes, that machine keeps feeding the UI. The
            // listener in the events layer tears it down and reconnects
            // against the new endpoint immediately.
            window.dispatchEvent(new Event("monocode:pairing-changed"));
            // Machine and project lists loaded at startup raced the async
            // redemption and cached empty or failed results: now that a
            // credential exists, both must read again.
            window.dispatchEvent(new Event("monocode:remote-machines"));
            window.dispatchEvent(new Event("monocode:remote-projects-changed"));
            // First pairing is exactly when a friend needs the working folder:
            // surface the machine folder picker once per browser instead of
            // leaving them in a workspace pointed at the operator's project.
            if (!localStorage.getItem("ai-id.folder-picked")) {
              localStorage.setItem("ai-id.folder-picked", "1");
              window.setTimeout(() => {
                window.dispatchEvent(new Event("monocode:open-remote-project"));
              }, 1200);
            }
          } catch {
            // Redemption failure leaves everything exactly as it was — the
            // existing pairing survives untouched and the link can be
            // opened again.
          }
          // A friend scanning a consumed or mistyped link must not land in a
          // silent empty app — say plainly what happened and what to do.
          if (!readPair()) {
            const notice = document.createElement("div");
            notice.setAttribute(
              "style",
              "position:fixed;inset:auto 16px 16px 16px;z-index:100;padding:14px 18px;border-radius:12px;background:rgba(20,18,30,0.92);color:#f0ecf8;font:14px/1.5 system-ui;backdrop-filter:blur(18px);border:1px solid rgba(255,255,255,0.12);max-width:420px;margin:0 auto;text-align:center",
            );
            notice.textContent = "This pairing link is invalid or expired — ask the operator for a fresh one.";
            document.body.appendChild(notice);
          }
        })();
      }

    }
  // The bootstrap refresh runs whenever a pairing exists — fresh link or
  // plain reload alike — because nothing else seeds the launch project.
    pairBootstrap = (async () => {
      try {
        await pairingRedemption;
        const pair = readPair();
        if (!pair) return;
        const token = pair.token;
        const connectEndpoint = pair.endpoint;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 4_000);
        try {
          const response = await fetch(`${connectEndpoint}/web/bootstrap`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          });
          if (response.ok) {
            const value = (await response.json()) as Record<string, unknown>;
            delete value.name;
            delete value.version;
            (window as { __AI_ID_BOOTSTRAP__?: unknown }).__AI_ID_BOOTSTRAP__ = value;
            // Persist the seeded project into the same registry the rail and
            // workspace read, so resolution never depends on the in-memory
            // bootstrap having landed before the first render.
            try {
              const project = (value as { project?: { environmentId?: unknown; projectId?: unknown; cwd?: unknown } }).project;
              if (
                project &&
                typeof project.environmentId === "string" &&
                typeof project.projectId === "string" &&
                typeof project.cwd === "string"
              ) {
                const slashed = project.cwd.replace(/\\/g, "/").replace(/\/+$/, "");
                const key = `remote://${project.environmentId}/${slashed.replace(/^\/+/, "")}`;
                const registryKey = "monocode.remote-projects.v2";
                const existing = JSON.parse(localStorage.getItem(registryKey) ?? "{}") as Record<string, unknown>;
                if (!existing[key]) {
                  existing[key] = {
                    key,
                    environmentId: project.environmentId,
                    projectId: project.projectId,
                    cwd: project.cwd,
                  };
                  localStorage.setItem(registryKey, JSON.stringify(existing));
                }
              }
            } catch {
              // seeding in memory still covers this boot
            }
            // The project rail seeds from this bootstrap whenever it reads,
            // but nothing knows to read again unless the change event
            // fires — the server-injected path never needed one because the
            // value existed before the first render.
            const notifySeeded = () => {
              window.dispatchEvent(new Event("monocode:remote-projects-changed"));
            // First pairing is exactly when a friend needs the working folder:
            // surface the machine folder picker once per browser instead of
            // leaving them in a workspace pointed at the operator's project.
            if (!localStorage.getItem("ai-id.folder-picked")) {
              localStorage.setItem("ai-id.folder-picked", "1");
              window.setTimeout(() => {
                window.dispatchEvent(new Event("monocode:open-remote-project"));
              }, 1200);
            }
              window.dispatchEvent(new Event("monocode:remote-machines"));
            };
            notifySeeded();
            setTimeout(notifySeeded, 1_500);
            setTimeout(notifySeeded, 4_500);
          }
        } finally {
          clearTimeout(timeout);
        }
      } catch {
        // Without the bootstrap the app still boots; it simply has no
        // launch project, like a fresh server with nothing to open.
      }
    })();
  } catch {
    // Pairing is best-effort; the plain same-origin flow always remains.
  }
}

/** Absolute base for backend requests: the paired machine's public endpoint
 * when this build is hosted statically, or same-origin "" otherwise. */
export function apiBase(): string {
  try {
    return readPair()?.endpoint ?? "";
  } catch {
    return "";
  }
}

export function pairToken(): string {
  try {
    return readPair()?.token ?? "";
  } catch {
    return "";
  }
}

export function apiUrl(path: string): string {
  return `${apiBase()}${path}`;
}

if (typeof document !== "undefined") {
  document.documentElement.classList.add("ai-id-web");
  if (window.innerWidth < 720) {
    const defaults: Record<string, string> = {
      "monocode.insetLayout": "1",
      "monocode.projectRailOpen": "0",
      "monocode.sessionSidebarOpen": "0",
      "monocode.rightPanelOpen": "0",
    };
    for (const [key, value] of Object.entries(defaults)) {
      try {
        if (localStorage.getItem(key) == null) localStorage.setItem(key, value);
      } catch {
        // private mode
      }
    }
  }
}


function readStore<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem(STORE_PREFIX + key);
    return value == null ? fallback : (JSON.parse(value) as T);
  } catch {
    return fallback;
  }
}

function writeStore(key: string, value: unknown): void {
  try {
    localStorage.setItem(STORE_PREFIX + key, JSON.stringify(value));
  } catch {
    // Browser storage is best-effort; host-owned remote state is authoritative.
  }
}

type SessionRow = {
  id: string;
  cwd?: string;
  updatedAt?: number;
  archived?: boolean;
  pinned?: boolean;
  linkedWorkItem?: unknown;
  [key: string]: unknown;
};

function sessions(): SessionRow[] {
  return readStore<SessionRow[]>("sessions", []);
}

function saveSessions(rows: SessionRow[]): void {
  writeStore("sessions", rows);
}

function sessionSummary(row: SessionRow): SessionRow {
  return { ...row, blocks: undefined };
}

function webBootstrap():
  | { homeDir?: string; defaultCwd?: string }
  | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as {
    __AI_ID_BOOTSTRAP__?: { homeDir?: string; defaultCwd?: string };
  }).__AI_ID_BOOTSTRAP__;
}

function localCommand(command: string, args: InvokeArgs): { handled: boolean; value?: unknown } {
  const handled = (value: unknown = null) => ({ handled: true, value });
  switch (command) {
    case "take_window_transfer":
    case "quit_poll_reply":
    case "quit_decision":
    case "quit_ready":
    case "hide_window":
    case "destroy_window":
    case "set_traffic_lights_visible":
    case "set_dock_badge":
    case "set_window_background_blur":
    case "set_window_glass_enabled":
    case "set_trackpad_zoom_enabled":
    case "mono_menu_bar_set_visible":
    case "open_new_window":
    case "show_notification":
    case "request_notification_permission":
    case "open_notification_settings":
    case "copy_file_to_clipboard":
    case "reveal_path":
    case "open_path_with_default_app":
    case "open_in_external_editor":
    case "autosave_set_enabled":
    case "keybindings_set_overrides":
    case "quick_composer_set_enabled":
    case "quick_composer_ack":
    case "quick_composer_dismiss":
    case "quick_composer_release_capture":
    case "quick_git_open":
    case "quick_git_fit":
    case "quick_composer_fit":
    case "reminder_configure":
    case "reminder_register_window":
    case "harness_kill_all":
      return handled();
    case "reminder_set": {
      const existing = readStore<unknown[]>("reminders", []);
      const rows = Array.isArray(args.sessionIds)
        ? args.sessionIds.map((sessionId) => ({ sessionId, dueAt: args.dueAt, firedAt: null }))
        : [];
      writeStore("reminders", [...existing.filter((row) => !rows.some((next) => next.sessionId === (row as {sessionId?: unknown}).sessionId)), ...rows]);
      return handled();
    }
    case "reminder_clear": {
      const ids = new Set(Array.isArray(args.sessionIds) ? args.sessionIds : []);
      writeStore("reminders", readStore<unknown[]>("reminders", []).filter((row) => !ids.has((row as {sessionId?: unknown}).sessionId)));
      return handled();
    }
    case "notification_permission":
      return handled(typeof Notification === "undefined" ? "denied" : Notification.permission);
    case "home_dir":
      return handled(webBootstrap()?.homeDir ?? "/");
    case "default_cwd":
      return handled(webBootstrap()?.defaultCwd ?? "/");
    case "harness_runtime_binary_paths":
      return handled(args.paths && typeof args.paths === "object" ? args.paths : {});
    case "harness_latest_version":
      return handled(null);
    case "harness_update_check_claim":
      return handled(false);
    case "list_external_editors":
    case "list_skills":
    case "session_list_linked":
    case "session_list_in_flight":
    case "mobile_list_dir":
    case "claude_mcp_list":
    case "omp_active_assistant_texts":
    case "omp_session_interjections":
    case "cursor_subagent_runs":
    case "cursor_tool_calls":
    case "resource_processes":
    case "control_scopes":
    case "artifacts_list":
    case "notes_list":
    case "automations_list":
    case "automation_runs_list":
    case "automation_runs_recover":
    case "mcp_discover":
      return handled([]);
    case "reminder_list":
      return handled(readStore("reminders", []));
    case "reminder_take_open":
      return handled(null);
    case "reminder_open":
      return handled();
    case "mobile_status":
      return handled({ enabled: false, listening: false, name: "AI-IDE", fingerprint: null, addresses: [], devices: [], openRouter: false, remoteAddress: "", routerStatus: "Off" });
    case "resource_usage":
      return handled({ cpuPercent: 0, memoryPressure: 0 });
    case "clipboard_file_paths":
      return handled([]);
    case "clipboard_image":
      return handled(null);
    case "app_cli_path":
      return handled("");
    case "mono_chat_keep_alive":
    case "quick_composer_take":
    case "quick_git_state":
    case "quick_composer_prepare":
    case "mono_chat_state":
    case "control_load":
      return handled(null);
    case "fetch_link_preview":
      return handled(null);
    case "fetch_inbox_media":
      return handled(null);
    case "fetch_claude_usage":
      return handled({ status: "unavailable", error: "Claude usage unavailable" });
    case "fetch_devin_usage":
      return handled({ status: "unavailable", error: "Devin usage unavailable" });
    case "fetch_opencode_go_usage":
      return handled({ status: "unavailable", error: "OpenCode Go usage unavailable" });
    case "fetch_pi_usage":
      return handled({ status: "unavailable", error: "Pi usage unavailable" });
    case "provider_account_identity":
      return handled(null);
    case "harness_free_port":
      return handled(0);
    case "workspace_get_snapshot":
      return handled(readStore("workspaceSnapshot", null));
    case "workspace_set_snapshot":
      writeStore("workspaceSnapshot", args.snapshot ?? null);
      return handled();
    case "session_get":
    case "mono_session_get": {
      const row = sessions().find((entry) => entry.id === args.sessionId);
      return handled(row ?? null);
    }
    case "mono_session_find":
      return handled(null);
    case "mono_session_page":
      return handled({ blocks: [], complete: true });
    case "session_tool_detail":
      return handled(null);
    case "session_upsert":
    case "mono_session_upsert": {
      const rows = sessions();
      const record = { ...(args.record ?? args) as SessionRow };
      if (!record.id) return handled(null);
      const next = rows.filter((entry) => entry.id !== record.id);
      next.push(record);
      saveSessions(next);
      return handled(sessionSummary(record));
    }
    case "session_list_by_project":
      return handled(sessions().filter((entry) => entry.cwd === args.cwd).map(sessionSummary));
    case "session_delete":
      saveSessions(sessions().filter((entry) => entry.id !== args.sessionId));
      return handled();
    case "session_set_archived":
    case "session_set_pinned":
    case "session_set_linked_work_item":
    case "session_set_in_flight": {
      const rows = sessions();
      const row = rows.find((entry) => entry.id === args.sessionId);
      if (row) {
        if (command === "session_set_archived") row.archived = args.archived === true;
        if (command === "session_set_pinned") row.pinned = args.pinned === true;
        if (command === "session_set_linked_work_item") row.linkedWorkItem = args.item ?? null;
        saveSessions(rows);
      }
      return handled();
    }
    case "session_take_in_flight":
      return handled([]);
    case "session_rebase_project":
      return handled();
    case "session_search":
      return handled({ hits: [], truncated: false });
    case "cancel_session_search":
    case "cancel_project_search":
      return handled();
    case "notes_get":
    case "artifacts_get":
    case "mono_read":
      return handled(null);
    case "notes_upsert":
    case "artifacts_upsert":
    case "mono_save":
    case "mono_load":
    case "automations_upsert":
    case "automation_run_update":
      return handled(args);
    case "notes_delete":
    case "artifacts_delete":
    case "automations_delete":
    case "automation_run_now":
    case "automations_claim_due":
    case "automations_claim_event":
      return handled(command.endsWith("claim_due") || command.endsWith("claim_event") ? [] : null);
    case "inspect_paths":
      return handled([]);
    case "write_attachment":
      throw new Error("File attachments are uploaded directly from the browser in AI-IDE.");
    case "read_file_base64":
      throw new Error("This file is on a connected machine; open it through the project files.");
    case "save_generated_image":
      throw new Error("Generated images are not available in this web session yet.");
    case "delete_generated_images":
    case "forget_logo_file":
    case "remove_project_logo":
    case "remove_chat_background":
    case "remove_project_chat_background":
      return handled();
    case "save_project_logo":
    case "save_chat_background":
    case "save_project_chat_background":
      return handled(null);
    case "linear_status":
    case "jira_status":
    case "gitlab_status":
    case "azure_devops_status":
      return handled({ connected: false, installed: false, authenticated: false });
    case "linear_list_issues":
    case "linear_list_teams":
    case "jira_list_issues":
    case "jira_list_projects":
    case "gitlab_list_todos":
    case "gitlab_list_work_items":
    case "azure_devops_list_todos":
    case "azure_devops_list_work_items":
      return handled([]);
    case "mobile_invite":
    case "mobile_cancel_invite":
    case "mobile_revoke":
    case "mobile_configure":
      return handled(null);
    case "control_enable":
    case "control_disable":
    case "control_save":
    case "control_write_path":
    case "control_reply":
    case "control_attach_worker":
    case "control_turn_finished":
    case "control_authorize_turn":
      return handled(null);
  }
  return { handled: false };
}

type WebInvokeResult<T> = { result?: T; error?: string };
type PendingWebInvoke = {
  command: string;
  args: InvokeArgs;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

const pendingWebInvokes: PendingWebInvoke[] = [];
let webInvokeFlushQueued = false;

const BATCHABLE_COMMANDS = new Set([
  "remote_machines",
  "home_dir",
  "default_cwd",
  "file_icons",
  "list_dir",
  "list_project_files",
  "read_text_file",
  "read_binary_file",
  "read_file_preview",
  "stat_files",
  "git_diff_index",
  "git_diff_files",
  "git_diff_stats",
  "git_file_diff",
  "git_locate_files",
  "git_head_message",
  "git_pr_status",
  "git_history",
  "git_commit_files",
  "git_commit_file_diff",
  "git_staged_context",
  "git_range_context",
  "git_branches",
  "git_worktrees",
  "search_project",
  "git_github_status",
  "git_github_repo",
  "git_github_repositories",
  "git_github_work_items",
  "git_github_work_item",
  "git_github_work_item_details",
  "git_github_work_item_thread",
  "git_github_pr_diff",
  "git_github_pr_checks",
  "git_github_check_details",
]);

const BATCHABLE_REMOTE_METHODS = new Set([
  "projects.list",
  "projects.browse",
  "sessions.list",
  "sessions.get",
  "git.branches",
  "git.worktrees",
]);

function batchableWebCommand(command: string, args: InvokeArgs): boolean {
  if (command.startsWith("harness_resolve_")) return true;
  if (BATCHABLE_COMMANDS.has(command)) return true;
  if (command !== "remote_request") return false;
  return BATCHABLE_REMOTE_METHODS.has(String(args.method ?? ""));
}

async function postWebInvoke<T>(
  path: string,
  body: unknown,
  command?: string,
): Promise<WebInvokeResult<T>> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-AI-ID-Request": "1",
  };
  const paired = pairToken();
  if (paired) headers.Authorization = `Bearer ${paired}`;
  // A stalled tunnel or dying server must surface as an error, not a
  // forever-spinning composer or terminal. text.prompt is the deliberate
  // exception: the server allows it 130s because a composer answer can
  // legitimately generate that long — aborting earlier would kill healthy
  // answers and misreport them as unreachable. The controller stays armed
  // until the body is parsed: a response that stalls after headers is
  // exactly as dead as one that never starts.
  const timeoutMs = command === "text.prompt" ? 135_000 : 30_000;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(apiUrl(path), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("AI-IDE server did not answer in time — the machine may be unreachable");
    }
    throw error;
  }
  let value: WebInvokeResult<T>;
  try {
    value = (await response.json()) as WebInvokeResult<T>;
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("AI-IDE server stalled mid-response — the machine may be unreachable");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  if (controller.signal.aborted) {
    throw new Error("AI-IDE server stalled mid-response — the machine may be unreachable");
  }
  if (!response.ok || value.error) {
    throw new Error(value.error ?? `AI-IDE server returned HTTP ${response.status}`);
  }
  return value;
}

async function flushWebInvokes(): Promise<void> {
  webInvokeFlushQueued = false;
  const batch = pendingWebInvokes.splice(0);
  if (!batch.length) return;
  if (batch.length === 1) {
    const item = batch[0];
    try {
      const value = await postWebInvoke("/web/invoke", {
        command: item.command,
        args: item.args,
      }, item.command);
      item.resolve(value.result);
    } catch (error) {
      item.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return;
  }
  try {
    const value = await postWebInvoke<WebInvokeResult<unknown>[]>(
      "/web/invoke-batch",
      {
        requests: batch.map((item) => ({
          command: item.command,
          args: item.args,
        })),
      },
      // A batch carrying a composer generation inherits its long window —
      // most text.prompt invokes reach the server through this path.
      batch.some((item) => item.command === "text.prompt") ? "text.prompt" : undefined,
    );
    const results = value.result;
    if (!Array.isArray(results) || results.length !== batch.length)
      throw new Error("AI-IDE server returned an invalid command batch");
    batch.forEach((item, index) => {
      const result = results[index];
      if (result?.error) item.reject(new Error(result.error));
      else item.resolve(result?.result);
    });
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    for (const item of batch) item.reject(failure);
  }
}

// Terminals spawn on the paired machine itself: a `remote://` cwd naming the
// paired environment is the machine's own filesystem and must reach the host
// as a plain host path, or every spawn fails on a nonexistent directory.
function hostPathForPty(path: unknown): unknown {
  if (typeof path !== "string" || !path.startsWith("remote://")) return path;
  // Translation must not gate on a stored pair document: same-origin cookie
  // sessions carry none, and a remote:// cwd passed through untranslated is a
  // nonexistent path — the terminal dies on exactly the default fresh-user
  // journey. The prefix itself is the entire signal either way.
  const rest = path.slice("remote://".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return path;
  const hostPath = rest.slice(slash + 1);
  return /^[A-Za-z]:(\/|$)/.test(hostPath) ? hostPath : `/${hostPath}`;
}

async function webInvoke<T>(command: string, args?: InvokeArgs): Promise<T> {
  // Simultaneous boot/panel reads otherwise pay one loopback/network round trip
  // each and quickly hit the browser's HTTP/1.1 connection limit. Large file
  // payloads keep the legacy singleton path so a batch cannot exceed the
  // server's body limit sooner than an individual write would.
  if (
    !batchableWebCommand(command, args ?? {}) ||
    JSON.stringify(args ?? {}).length > 256 * 1024
  ) {
    const scrubbed =
      command === "pty_spawn" && args && typeof args === "object"
        ? { ...args, cwd: hostPathForPty((args as Record<string, unknown>).cwd) }
        : (args ?? {});
    const value = await postWebInvoke<T>("/web/invoke", {
      command,
      args: scrubbed,
    }, command);
    return value.result as T;
  }
  return new Promise<T>((resolve, reject) => {
    pendingWebInvokes.push({
      command,
      args: args ?? {},
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    if (!webInvokeFlushQueued) {
      webInvokeFlushQueued = true;
      queueMicrotask(() => void flushWebInvokes());
    }
  });
}

// Terminal input must reach the host in the exact order the user produced
// it. Concurrent fetches have no cross-request ordering, so every pty
// mutation chains onto the previous one: at most one is ever in flight,
// and same-tick bursts still collapse into a single batch upstream.
let ptyChain: Promise<unknown> = Promise.resolve();

// Answers that come out of the paired bootstrap rather than the server must
// still wait for that read to land: the app asks for its launch directory in
// the first moments of boot, long before a cross-origin bootstrap fetch could
// otherwise finish, and a wrong answer then is cached for the whole session.
const BOOTSTRAP_DEPENDENT_LOCALS = new Set(["default_cwd", "home_dir"]);

export async function unpairCurrentDevice(): Promise<void> {
  const pair = readPair();
  // The revocation is fired, not awaited: a dead or malicious machine could
  // otherwise hang the request forever and hold the local credential hostage
  // precisely while the user is trying to drop it. Local state clears now;
  // the server-side token dies when the call lands, or with the server.
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 3_000);
  // Same-origin always gets a logout attempt even without a stored pair: a
  // cookie-only session (or a partially cleared one) must still kill the
  // server-side device, or "sign out" is cosmetic. Cross-origin needs the
  // stored bearer; without it there is nothing the server would accept.
  const target = pair?.endpoint ?? window.location.origin;
  const headers: Record<string, string> = { "X-AI-ID-Request": "1" };
  if (pair) headers.authorization = `Bearer ${pair.token}`;
  void fetch(`${target}/web/logout`, {
    method: "POST",
    headers,
    signal: controller.signal,
    // keepalive lets the revocation outlive the page unload that sign-out
    // navigation triggers; without it the browser cancels the request
    // mid-flight and the device token stays valid server-side.
    keepalive: true,
  }).catch(() => undefined);
  clearPair();
}

if (typeof window !== "undefined") {
  window.addEventListener("monocode:unpair", () => {
    window.dispatchEvent(new Event("monocode:pairing-changed"));
    void unpairCurrentDevice().finally(() => window.location.assign("/"));
  });
}

export async function invoke<T>(
  command: string,
  args?: InvokeArgs,
  _options?: InvokeOptions,
): Promise<T> {
  if (BOOTSTRAP_DEPENDENT_LOCALS.has(command)) {
    await Promise.race([
      pairingRedemption.then(() => pairBootstrap),
      new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 10_000)),
    ]);
  }
  const local = localCommand(command, args ?? {});
  if (local.handled) return local.value as T;
  if (/^pty_(write|resize|spawn|kill|kill_all|status)$/.test(command)) {
    const run = ptyChain.then(() => pairBootstrap).then(() => webInvoke<T>(command, args ?? {}));
    ptyChain = run.catch(() => undefined);
    return run;
  }
  // A dead endpoint must not wedge every invoke behind a redemption that
  // never settles: after the ceiling the gate opens and the machine simply
  // answers 401s, which surfaces as an ordinary connection failure.
  const gate = Promise.race([
    pairingRedemption.then(() => pairBootstrap),
    new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 10_000)),
  ]);
  return gate.then(() => webInvoke<T>(command, args ?? {}));
}

export function isTauri(): boolean {
  return false;
}

export function convertFileSrc(path: string): string {
  return path;
}

export function transformCallback<T>(callback?: (response: T) => void): number {
  if (callback) callback(null as T);
  return 0;
}
