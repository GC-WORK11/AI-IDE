export type InvokeArgs = Record<string, unknown>;
export type InvokeOptions = unknown;

const STORE_PREFIX = "ai-id.local-command.";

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
    case "default_cwd":
      return handled("/");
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
      return handled({ enabled: false, listening: false, name: "AI ID", fingerprint: null, addresses: [], devices: [], openRouter: false, remoteAddress: null, routerStatus: null });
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
    case "fetch_devin_usage":
    case "fetch_opencode_go_usage":
    case "fetch_pi_usage":
      return handled(null);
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
      throw new Error("File attachments are uploaded directly from the browser in AI ID.");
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

async function webInvoke<T>(command: string, args?: InvokeArgs): Promise<T> {
  const response = await fetch("/web/invoke", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-AI-ID-Request": "1",
    },
    body: JSON.stringify({ command, args: args ?? {} }),
  });
  const value = await response.json().catch(() => ({})) as { result?: T; error?: string };
  if (!response.ok || value.error) {
    throw new Error(value.error ?? `AI ID server returned HTTP ${response.status}`);
  }
  return value.result as T;
}

export async function invoke<T>(
  command: string,
  args?: InvokeArgs,
  _options?: InvokeOptions,
): Promise<T> {
  const local = localCommand(command, args ?? {});
  if (local.handled) return local.value as T;
  return webInvoke<T>(command, args ?? {});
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
