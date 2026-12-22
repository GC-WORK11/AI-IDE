import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const API = "https://api.github.com";

function splitRepo(slug: string): [string, string] {
  const [owner = "", name = ""] = slug.trim().split("/");
  if (!owner || !name || name.includes("/") || /\s/.test(owner) || /\s/.test(name))
    throw new Error("GitHub did not return a repository");
  return [owner, name];
}

function repoPath(slug: string): string {
  const [owner, name] = splitRepo(slug);
  return `repos/${owner}/${name}`;
}

async function api(
  token: string,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    accept?: string;
    maxBytes?: number;
  } = {},
): Promise<string> {
  const normalized = path.replace(/^https:\/\/api\.github\.com\/?/, "").replace(/^\/+/, "");
  const response = await fetch(`${API}/${normalized}`, {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: options.accept ?? "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(30_000),
  });
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
  let text: string;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`GitHub response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    text = Buffer.concat(chunks).toString("utf8");
  } else {
    text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) throw new Error(`GitHub response exceeded ${maxBytes} bytes`);
  }
  if (!response.ok) {
    let message = response.statusText;
    try {
      const parsed = JSON.parse(text) as { message?: string };
      if (parsed.message) message = parsed.message;
    } catch {
      // Keep the HTTP status text.
    }
    throw new Error(`HTTP ${response.status}: ${message}`);
  }
  return text;
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function positionalArgs(args: string[]): string[] {
  const valueFlags = new Set([
    "--state", "--limit", "--repo", "--json", "--assignee", "--search",
    "--body-file", "--hostname", "--method", "--title", "--body", "--base", "--head", "-f", "-F", "--raw-field", "--field",
  ]);
  const booleanFlags = new Set(["--silent", "--merge", "--squash", "--rebase", "--undo"]);
  const out: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (valueFlags.has(arg)) index++;
    else if (!booleanFlags.has(arg) && !arg.startsWith("-")) out.push(arg);
  }
  return out;
}

async function inferRepo(cwd: string): Promise<string> {
  const { stdout } = await exec("git", ["config", "--get", "remote.origin.url"], {
    cwd,
    timeout: 5_000,
    maxBuffer: 1024 * 1024,
  });
  const url = stdout.trim();
  const match =
    url.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/) ??
    url.match(/^ssh:\/\/git@github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
  if (!match) throw new Error("GitHub did not return a repository");
  return `${match[1]}/${match[2]}`;
}

function upper(value: unknown): string {
  return String(value ?? "").trim().toUpperCase();
}

function user(value: any) {
  const login = value?.login ?? "";
  return { login, avatarUrl: value?.avatar_url ?? value?.avatarUrl ?? "" };
}

function itemBase(row: any, pull: boolean) {
  return {
    number: row.number,
    title: row.title ?? "",
    url: row.html_url ?? row.url ?? "",
    state: pull && (row.merged || row.merged_at || row.pull_request?.merged_at) ? "MERGED" : upper(row.state),
    stateReason: row.state_reason ? upper(row.state_reason) : undefined,
    createdAt: row.created_at ?? "",
    updatedAt: row.updated_at ?? "",
    labels: (row.labels ?? []).map((label: any) => ({
      name: label.name ?? "",
      color: label.color ?? "",
    })),
    assignees: (row.assignees ?? []).map(user),
    isDraft: row.draft === true,
    body: row.body ?? "",
    author: user(row.user),
  };
}

async function graphql(token: string, query: string, variables: Record<string, unknown>): Promise<string> {
  const text = await api(token, "graphql", {
    method: "POST",
    body: { query, variables },
  });
  try {
    const parsed = JSON.parse(text) as { errors?: Array<{ message?: string }> };
    if (parsed.errors?.length)
      throw new Error(parsed.errors[0]?.message || "GitHub GraphQL request failed");
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("GitHub GraphQL returned invalid JSON");
    throw error;
  }
  return text;
}

async function fieldValue(value: string): Promise<unknown> {
  if (value.startsWith("@")) return readFile(value.slice(1), "utf8");
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  return value;
}

async function directApi(token: string, args: string[]): Promise<string | undefined> {
  const positional = positionalArgs(args).slice(1);
  if (positional[0] === "graphql") {
    const fields: Record<string, unknown> = {};
    for (let index = 0; index < args.length; index++) {
      if (!["-f", "-F", "--raw-field", "--field"].includes(args[index])) continue;
      const raw = args[++index];
      const separator = raw.indexOf("=");
      if (separator <= 0) throw new Error("Invalid GitHub API field");
      const key = raw.slice(0, separator);
      const value = raw.slice(separator + 1);
      fields[key] = args[index - 1] === "-f" || args[index - 1] === "--raw-field"
        ? value
        : await fieldValue(value);
    }
    const query = String(fields.query ?? "");
    delete fields.query;
    if (!query) throw new Error("GitHub GraphQL query is missing");
    return graphql(token, query, fields);
  }
  const endpoint = positional[0];
  if (!endpoint) return undefined;
  return api(token, endpoint, { method: upper(flag(args, "--method") || "GET") });
}

function selectedFields(args: string[]): string[] {
  return String(flag(args, "--json") ?? "").split(",").map((field) => field.trim()).filter(Boolean);
}

function selectFields(row: Record<string, unknown>, fields: string[]): string {
  if (!fields.length) return JSON.stringify(row);
  return JSON.stringify(Object.fromEntries(fields.map((field) => [field, row[field]])));
}

async function authenticatedLogin(token: string): Promise<string> {
  const row = JSON.parse(await api(token, "user")) as { login?: string };
  return row.login ?? "";
}

async function restRows(
  token: string,
  path: string,
  limit: number,
  keep: (row: any) => boolean = () => true,
  maxPages = 10,
): Promise<any[]> {
  const rows: any[] = [];
  for (let page = 1; page <= maxPages && rows.length < limit; page++) {
    const separator = path.includes("?") ? "&" : "?";
    const result = JSON.parse(await api(
      token,
      `${path}${separator}per_page=100&page=${page}`,
    )) as any[];
    rows.push(...result.filter(keep));
    if (!Array.isArray(result) || result.length < 100) break;
  }
  return rows;
}

async function directList(token: string, args: string[]): Promise<string> {
  const kind = args[0];
  const pull = kind === "pr";
  const repo = flag(args, "--repo") ?? "";
  const state = String(flag(args, "--state") ?? "open").toLowerCase();
  const limit = Math.max(1, Math.min(100, Number(flag(args, "--limit")) || 30));
  const search = String(flag(args, "--search") ?? "").trim();
  let rows: any[] = [];
  if (search) {
    const hasStateQualifier = /(?:^|\s)(?:is:(?:open|closed|merged)|state:\S+|merged:\S+|closed:\S+)/i.test(search);
    const parts = [
      `repo:${repo}`,
      pull ? "is:pr" : "is:issue",
      ...(state === "all" || hasStateQualifier ? [] : [`is:${state}`]),
      search,
    ];
    if (args.includes("@me")) parts.push("assignee:@me");
    const result = JSON.parse(await api(
      token,
      `search/issues?q=${encodeURIComponent(parts.join(" "))}&per_page=${limit}`,
    )) as { items?: any[] };
    rows = result.items ?? [];
  } else {
    let assignee = String(flag(args, "--assignee") ?? "");
    if (assignee === "@me") assignee = await authenticatedLogin(token);
    if (pull) {
      rows = await restRows(
        token,
        `${repoPath(repo)}/pulls?state=${state === "all" ? "all" : state}`,
        limit,
        (row) => !assignee || (row.assignees ?? []).some((rowUser: any) => rowUser.login === assignee) || row.assignee?.login === assignee,
      );
    } else {
      const query = new URLSearchParams({ state: state === "all" ? "all" : state });
      if (assignee) query.set("assignee", assignee);
      rows = await restRows(token, `${repoPath(repo)}/issues?${query}`, limit, (row) => !row.pull_request);
    }
    rows = rows.slice(0, limit);
  }
  return JSON.stringify(rows.slice(0, limit).map((row) => itemBase(row, pull)));
}

async function statusCheckRollup(token: string, repo: string, sha: string): Promise<unknown[]> {
  let graphQLError: unknown;
  if (/^[0-9a-f]{40}$/i.test(sha)) {
    try {
      const [owner, name] = splitRepo(repo);
      const nodes: any[] = [];
      let after: string | null = null;
      for (let page = 0; page < 10; page++) {
        const result = JSON.parse(await graphql(
          token,
          `query($owner:String!,$name:String!,$oid:GitObjectID!,$after:String){
            repository(owner:$owner,name:$name){
              object(oid:$oid){
                ... on Commit {
                  statusCheckRollup {
                    contexts(first:100,after:$after) {
                      nodes {
                        __typename
                        ... on StatusContext { context state targetUrl createdAt }
                        ... on CheckRun {
                          name
                          checkSuite { workflowRun { workflow { name } } }
                          status conclusion startedAt completedAt detailsUrl
                        }
                      }
                      pageInfo { hasNextPage endCursor }
                    }
                  }
                }
              }
            }
          }`,
          { owner, name, oid: sha, after },
        )) as any;
        const contexts = result.data?.repository?.object?.statusCheckRollup?.contexts;
        if (!Array.isArray(contexts?.nodes)) throw new Error("GitHub did not return status checks");
        nodes.push(...contexts.nodes);
        if (!contexts.pageInfo?.hasNextPage) break;
        after = contexts.pageInfo.endCursor ?? null;
        if (!after) break;
      }
      return nodes.map((check) => ({
        ...check,
        workflowName: check?.checkSuite?.workflowRun?.workflow?.name ?? "",
      }));
    } catch (error) {
      graphQLError = error;
    }
  }
  const checks: unknown[] = [];
  const restErrors: unknown[] = [];
  try {
    const runRows: any[] = [];
    for (let page = 1; page <= 10; page++) {
      const runs = JSON.parse(await api(
        token,
        `${repoPath(repo)}/commits/${sha}/check-runs?per_page=100&page=${page}`,
      )) as { check_runs?: any[] };
      const batch = runs.check_runs ?? [];
      runRows.push(...batch);
      if (batch.length < 100) break;
    }
    checks.push(...runRows.map((check) => ({
      __typename: "CheckRun",
      name: check.name ?? "",
      workflowName: "",
      status: upper(check.status),
      conclusion: upper(check.conclusion),
      detailsUrl: check.details_url ?? "",
      startedAt: check.started_at ?? null,
      completedAt: check.completed_at ?? null,
    })));
  } catch (error) {
    restErrors.push(error);
  }
  try {
    const statuses = await restRows(token, `${repoPath(repo)}/commits/${sha}/statuses`, 1000);
    checks.push(...statuses.map((check) => ({
      __typename: "StatusContext",
      context: check.context ?? "",
      state: upper(check.state),
      targetUrl: check.target_url ?? "",
      createdAt: check.created_at ?? null,
    })));
  } catch (error) {
    restErrors.push(error);
  }
  if (restErrors.length) throw restErrors[0];
  if (!checks.length && graphQLError && !/^[0-9a-f]{40}$/i.test(sha)) throw graphQLError;
  return checks;
}

async function directView(token: string, cwd: string, args: string[]): Promise<string | undefined> {
  const positional = positionalArgs(args).slice(1);
  const kind = args[0];
  const pull = kind === "pr";
  const number = positional[1];
  if (number !== undefined && !/^\d+$/.test(number)) return undefined;
  if (number === undefined && !pull) return undefined;
  const repo = flag(args, "--repo") ?? await inferRepo(cwd);
  let row: any;
  if (number !== undefined) {
    row = JSON.parse(await api(token, `${repoPath(repo)}/${pull ? "pulls" : "issues"}/${number}`)) as any;
  } else {
    const { stdout } = await exec("git", ["branch", "--show-current"], {
      cwd,
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    });
    const branch = stdout.trim();
    if (!branch) throw new Error("No branch is checked out");
    const [owner] = splitRepo(repo);
    const rows = JSON.parse(await api(
      token,
      `${repoPath(repo)}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=1`,
    )) as any[];
    row = rows[0];
    if (!row) throw new Error("no pull requests found for branch");
  }
  const mapped: Record<string, unknown> = {
    ...itemBase(row, pull),
    baseRefName: pull ? row.base?.ref ?? "" : undefined,
    headRefName: pull ? row.head?.ref ?? "" : undefined,
    baseRefOid: pull ? row.base?.sha ?? "" : undefined,
    headRefOid: pull ? row.head?.sha ?? "" : undefined,
    additions: pull ? row.additions : undefined,
    deletions: pull ? row.deletions : undefined,
  };
  const fields = selectedFields(args);
  if (pull && fields.includes("files")) {
    const files = await restRows(token, `${repoPath(repo)}/pulls/${number}/files`, 1000);
    mapped.files = files.map((file) => ({
      path: file.filename ?? "",
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
    }));
  }
  if (pull && fields.includes("reviewDecision")) {
    try {
      const [owner, name] = splitRepo(repo);
      const result = JSON.parse(await graphql(
        token,
        "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewDecision}}}",
        { owner, name, number: Number(number) },
      )) as any;
      mapped.reviewDecision = result.data?.repository?.pullRequest?.reviewDecision ?? "";
    } catch {
      mapped.reviewDecision = "";
    }
  }
  if (pull && fields.includes("statusCheckRollup"))
    mapped.statusCheckRollup = await statusCheckRollup(token, repo, String(mapped.headRefOid ?? ""));
  return selectFields(mapped, fields);
}

async function directRepoView(token: string, cwd: string, args: string[]): Promise<string> {
  const repo = flag(args, "--repo") ?? await inferRepo(cwd);
  const row = JSON.parse(await api(token, repoPath(repo))) as any;
  const parent = row.parent
    ? {
        name: row.parent.name ?? "",
        owner: { login: row.parent.owner?.login ?? "" },
      }
    : null;
  return selectFields({
    nameWithOwner: row.full_name ?? repo,
    parent,
  }, selectedFields(args));
}

async function directComment(token: string, args: string[]): Promise<string | undefined> {
  const positional = positionalArgs(args).slice(1);
  const number = positional[1];
  const repo = flag(args, "--repo");
  const bodyFile = flag(args, "--body-file");
  if (!/^\d+$/.test(number ?? "") || !repo || !bodyFile) return undefined;
  const body = await readFile(bodyFile, "utf8");
  const row = JSON.parse(await api(token, `${repoPath(repo)}/issues/${number}/comments`, {
    method: "POST",
    body: { body },
  })) as { html_url?: string };
  return `${row.html_url ?? ""}\n`;
}

async function gitText(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

async function filledPullRequest(token: string, cwd: string, repo: string): Promise<{ title: string; body: string; base: string; head: string }> {
  const head = await gitText(cwd, ["branch", "--show-current"]);
  if (!head) throw new Error("No branch is checked out");
  const repository = JSON.parse(await api(token, repoPath(repo))) as { default_branch?: string };
  const configuredBase = await gitText(cwd, ["config", "--get", `branch.${head}.gh-merge-base`]).catch(() => "");
  const base = configuredBase || repository.default_branch || "main";
  let start = "";
  for (const ref of [`origin/${base}`, base]) {
    start = await gitText(cwd, ["rev-parse", "--verify", ref]).catch(() => "");
    if (start) break;
  }
  if (!start) throw new Error(`Could not find the ${base} revision`);
  const output = await gitText(cwd, [
    "log", "--reverse", "--format=%s%x00%b%x01", `${start}..HEAD`,
  ]);
  const commits = output.split("\x01").map((entry) => entry.replace(/^\n+|\n+$/g, "")).filter(Boolean)
    .map((entry) => {
      const [title = "", ...rest] = entry.split("\x00");
      return { title: title.trim(), body: rest.join("\x00").trim() };
    });
  if (!commits.length) throw new Error("This branch has no commits ahead of its base");
  if (commits.length === 1) {
    return { title: commits[0].title, body: commits[0].body, base, head };
  }
  return {
    title: head,
    body: commits.map((commit) => `- ${commit.title}`).join("\n"),
    base,
    head,
  };
}

async function directPrCreate(token: string, cwd: string, args: string[]): Promise<string | undefined> {
  const repo = flag(args, "--repo") ?? await inferRepo(cwd);
  let title = flag(args, "--title");
  let body = flag(args, "--body");
  let base = flag(args, "--base");
  let head = flag(args, "--head");
  if ((!title || !base || !head) && args.includes("--fill")) {
    const filled = await filledPullRequest(token, cwd, repo);
    title ??= filled.title;
    body ??= filled.body;
    base ??= filled.base;
    head ??= filled.head;
  }
  if (!title || !base || !head) return undefined;
  const row = JSON.parse(await api(token, `${repoPath(repo)}/pulls`, {
    method: "POST",
    body: { title, body: body ?? "", base, head },
  })) as { html_url?: string };
  return `${row.html_url ?? ""}\n`;
}

async function directPrMutation(token: string, args: string[]): Promise<string | undefined> {
  const positional = positionalArgs(args).slice(1);
  const action = args[1];
  const number = positional[1];
  const repo = flag(args, "--repo");
  if (!/^\d+$/.test(number ?? "") || !repo) return undefined;
  if (action === "merge") {
    const method = args.includes("--squash") ? "squash" : args.includes("--rebase") ? "rebase" : "merge";
    return api(token, `${repoPath(repo)}/pulls/${number}/merge`, {
      method: "PUT",
      body: { merge_method: method },
    });
  }
  if (action === "close" || action === "reopen") {
    return api(token, `${repoPath(repo)}/pulls/${number}`, {
      method: "PATCH",
      body: { state: action === "close" ? "closed" : "open" },
    });
  }
  if (action === "ready") {
    const pull = JSON.parse(await api(token, `${repoPath(repo)}/pulls/${number}`)) as { node_id?: string };
    if (!pull.node_id) throw new Error("GitHub did not return a pull request id");
    const mutation = args.includes("--undo")
      ? "mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){pullRequest{id}}}"
      : "mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id}}}";
    return graphql(token, mutation, { id: pull.node_id });
  }
  return undefined;
}

async function directPrDiff(token: string, args: string[]): Promise<string | undefined> {
  const positional = positionalArgs(args).slice(1);
  const number = positional[1];
  const repo = flag(args, "--repo");
  if (!/^\d+$/.test(number ?? "") || !repo) return undefined;
  return api(token, `${repoPath(repo)}/pulls/${number}`, {
    accept: "application/vnd.github.v3.diff",
    maxBytes: 4 * 1024 * 1024 + 1,
  });
}

/** Executes the small gh-cli surface AI-IDE uses directly against GitHub.
 * Returns undefined for shapes intentionally left to the real CLI. */
export async function directGh(token: string, cwd: string, args: string[]): Promise<string | undefined> {
  if (args[0] === "api") return directApi(token, args);
  if (args[0] === "repo" && args[1] === "view") return directRepoView(token, cwd, args);
  if ((args[0] === "issue" || args[0] === "pr") && args[1] === "list") return directList(token, args);
  if ((args[0] === "issue" || args[0] === "pr") && args[1] === "view") return directView(token, cwd, args);
  if ((args[0] === "issue" || args[0] === "pr") && args[1] === "comment") return directComment(token, args);
  if (args[0] === "pr" && args[1] === "create") return directPrCreate(token, cwd, args);
  if (args[0] === "pr" && ["merge", "ready", "close", "reopen"].includes(args[1])) return directPrMutation(token, args);
  if (args[0] === "pr" && args[1] === "diff") return directPrDiff(token, args);
  return undefined;
}