import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { directGh } from "./github-direct";

const exec = promisify(execFile);

type GithubRequestAuth = { token: string };
const githubRequestAuth = new AsyncLocalStorage<GithubRequestAuth>();

export function withGithubToken<T>(token: string, run: () => Promise<T>): Promise<T> {
  if (token.length < 20 || token.length > 4096 || /\s/.test(token))
    return Promise.reject(new Error("Invalid GitHub request credential"));
  return githubRequestAuth.run({ token }, run);
}
const MAX_BUFFER = 16 * 1024 * 1024;
const MONOCODE_STAR_ENDPOINT = "/user/starred/hardbeat920/monocode";

function baseGithubEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
    GH_PAGER: "cat",
    GIT_PAGER: "cat",
  };
}

export function githubGhEnv(): NodeJS.ProcessEnv {
  const env = baseGithubEnv();
  const token = githubRequestAuth.getStore()?.token;
  if (token) {
    env.GH_TOKEN = token;
    env.GITHUB_TOKEN = token;
  }
  return env;
}

export function githubGitEnv(): NodeJS.ProcessEnv {
  const env = baseGithubEnv();
  const token = githubRequestAuth.getStore()?.token;
  if (token) {
    const index = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
    env.GIT_CONFIG_COUNT = String(index + 1);
    env[`GIT_CONFIG_KEY_${index}`] = "http.https://github.com/.extraheader";
    env[`GIT_CONFIG_VALUE_${index}`] = `AUTHORIZATION: bearer ${token}`;
  }
  return env;
}

function errorText(error: unknown): string {
  const value = error as { stderr?: string; stdout?: string; message?: string; code?: string };
  const detail = String(value.stderr ?? "").trim() || String(value.stdout ?? "").trim();
  if (detail) return detail;
  if (value.code === "ENOENT") return "GitHub CLI (`gh`) is not installed.";
  return value.message ?? String(error);
}

export async function gh(root: string, args: string[], allowEmpty = false): Promise<string> {
  const token = githubRequestAuth.getStore()?.token;
  if (token) {
    const direct = await directGh(token, root, args);
    if (direct !== undefined) {
      const text = direct.trim();
      if (!text && !allowEmpty) throw new Error("GitHub returned no output");
      return text;
    }
  }
  try {
    const { stdout } = await exec("gh", args, {
      cwd: root,
      env: githubGhEnv(),
      timeout: 30_000,
      maxBuffer: MAX_BUFFER,
    });
    const text = stdout.trim();
    if (!text && !allowEmpty) throw new Error("gh returned no output");
    return text;
  } catch (error) {
    throw new Error(errorText(error));
  }
}

export async function git(root: string, args: string[], allowEmpty = false): Promise<string> {
  try {
    const { stdout } = await exec("git", args, {
      cwd: root,
      env: githubGitEnv(),
      timeout: 30_000,
      maxBuffer: MAX_BUFFER,
    });
    const text = stdout.trim();
    if (!text && !allowEmpty) throw new Error(`git ${args.join(" ")} returned no output`);
    return text;
  } catch (error) {
    throw new Error(errorText(error));
  }
}

export function splitGithubRepo(slug: string): [string, string] {
  const [owner = "", name = ""] = slug.trim().split("/");
  if (
    !owner ||
    !name ||
    name.includes("/") ||
    /\s/.test(owner) ||
    /\s/.test(name)
  )
    throw new Error("GitHub did not return a repository");
  return [owner, name];
}

function githubRepo(slug: string): string {
  const [owner, name] = splitGithubRepo(slug);
  return `${owner}/${name}`;
}

export function githubAvatarUrl(login: string): string {
  const value = login.trim();
  return value ? `https://avatars.githubusercontent.com/${encodeURIComponent(value)}?s=64` : "";
}

export async function githubStatus(): Promise<{ connected: boolean; installed: boolean; authenticated: boolean }> {
  try {
    await exec("gh", ["--version"], { env: githubGhEnv(), timeout: 5_000 });
  } catch {
    const token = githubRequestAuth.getStore()?.token;
    if (token) {
      const authenticated = await directGh(token, ".", ["api", "user"])
        .then(() => true)
        .catch(() => false);
      return { connected: authenticated, installed: false, authenticated };
    }
    return { connected: false, installed: false, authenticated: false };
  }
  const authenticated = await exec(
    "gh",
    ["auth", "status", "--active", "--hostname", "github.com"],
    { env: githubGhEnv(), timeout: 10_000 },
  ).then(() => true).catch(() => false);
  return { connected: authenticated, installed: true, authenticated };
}

export async function githubMonocodeStarStatus(): Promise<"starred" | "notStarred" | "unavailable"> {
  try {
    await gh(".", ["api", "--silent", MONOCODE_STAR_ENDPOINT], true);
    return "starred";
  } catch (error) {
    return String(error).includes("HTTP 404") ? "notStarred" : "unavailable";
  }
}

export async function githubStarMonocode(): Promise<void> {
  await gh(".", ["api", "--silent", "--method", "PUT", MONOCODE_STAR_ENDPOINT], true);
}

export async function githubRepoFor(cwd: string): Promise<string> {
  const json = await gh(cwd, ["repo", "view", "--json", "nameWithOwner"]);
  const value = JSON.parse(json) as { nameWithOwner?: string };
  return githubRepo(String(value.nameWithOwner ?? ""));
}

export async function githubRepositoriesFor(cwd: string): Promise<string[]> {
  const json = await gh(cwd, ["repo", "view", "--json", "nameWithOwner,parent"]);
  const value = JSON.parse(json) as {
    nameWithOwner?: string;
    parent?: { name?: string; owner?: { login?: string } } | null;
  };
  const repos = [githubRepo(String(value.nameWithOwner ?? ""))];
  const parentOwner = value.parent?.owner?.login?.trim();
  const parentName = value.parent?.name?.trim();
  if (parentOwner && parentName) {
    const parent = githubRepo(`${parentOwner}/${parentName}`);
    if (parent.toLowerCase() !== repos[0].toLowerCase()) repos.push(parent);
  }
  return repos;
}

type Label = { name?: string; color?: string };
type Assignee = { login?: string; avatarUrl?: string };
type WorkRow = {
  number?: number;
  title?: string;
  url?: string;
  state?: string;
  stateReason?: string;
  createdAt?: string;
  updatedAt?: string;
  labels?: Label[];
  assignees?: Assignee[];
  isDraft?: boolean;
};

function workItem(row: WorkRow, kind: "issue" | "pr", repo: string) {
  return {
    kind,
    number: Number(row.number ?? 0),
    title: row.title ?? "",
    url: row.url ?? "",
    state: row.state ?? "",
    ...(row.stateReason ? { stateReason: row.stateReason } : {}),
    ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    updatedAt: row.updatedAt ?? "",
    labels: (row.labels ?? []).map((label) => ({
      name: label.name ?? "",
      color: label.color ?? "",
    })),
    assignees: (row.assignees ?? []).map((assignee) => {
      const login = assignee.login ?? "";
      return { login, avatarUrl: assignee.avatarUrl ?? githubAvatarUrl(login) };
    }),
    draft: row.isDraft === true,
    repo,
  };
}

const issueFields = "number,title,url,state,stateReason,createdAt,updatedAt,labels,assignees";
const prFields = "number,title,url,state,createdAt,updatedAt,labels,assignees,isDraft";

function validKind(kind: unknown): "issue" | "pr" {
  if (kind !== "issue" && kind !== "pr") throw new Error("Unknown GitHub task kind");
  return kind;
}

function positiveNumber(value: unknown): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0)
    throw new Error("GitHub task number must be positive");
  return number;
}

export async function githubWorkItems(
  cwd: string,
  repoValue: string,
  kindValue: unknown,
  assignedToMe: unknown,
  stateValue: unknown,
  searchValue: unknown,
  limitValue: unknown,
) {
  const kind = validKind(kindValue);
  const repo = githubRepo(repoValue);
  const state = String(stateValue ?? "").toLowerCase() === "all" ? "all" : "open";
  const limit = Math.max(1, Math.min(100, Number(limitValue) || 30));
  const args = [
    kind,
    "list",
    "--state",
    state,
    "--limit",
    String(limit),
    "--repo",
    repo,
    "--json",
    kind === "pr" ? prFields : issueFields,
  ];
  if (assignedToMe === true) args.push("--assignee", "@me");
  const search = String(searchValue ?? "").trim();
  if (search) args.push("--search", search);
  const rows = JSON.parse(await gh(cwd, args)) as WorkRow[];
  return rows.map((row) => workItem(row, kind, repo));
}

export async function githubWorkItem(
  cwd: string,
  repoValue: string,
  kindValue: unknown,
  numberValue: unknown,
) {
  const kind = validKind(kindValue);
  const repo = githubRepo(repoValue);
  const number = positiveNumber(numberValue);
  const json = await gh(cwd, [
    kind,
    "view",
    String(number),
    "--repo",
    repo,
    "--json",
    kind === "pr" ? prFields : issueFields,
  ]);
  return workItem(JSON.parse(json) as WorkRow, kind, repo);
}

export async function githubWorkItemDetails(
  cwd: string,
  repoValue: string,
  kindValue: unknown,
  numberValue: unknown,
) {
  const kind = validKind(kindValue);
  const repo = githubRepo(repoValue);
  const number = positiveNumber(numberValue);
  const fields = kind === "pr" ? "body,author,baseRefName,headRefName,reviewDecision" : "body,author";
  const row = JSON.parse(await gh(cwd, [kind, "view", String(number), "--repo", repo, "--json", fields])) as {
    body?: string;
    author?: { login?: string } | null;
    baseRefName?: string;
    headRefName?: string;
    reviewDecision?: string;
  };
  const author = row.author?.login ?? "";
  return {
    body: row.body ?? "",
    author,
    authorAvatarUrl: githubAvatarUrl(author),
    baseRefName: row.baseRefName ?? "",
    headRefName: row.headRefName ?? "",
    reviewDecision: row.reviewDecision ?? "",
  };
}

const ISSUE_THREAD_QUERY = `
query InboxIssueThread($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      comments(last: 40) {
        totalCount
        nodes { id author { login } body createdAt url isMinimized }
      }
    }
  }
}
`;

const PR_THREAD_QUERY = `
query InboxPullRequestThread($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewDecision
      baseRefName
      headRefName
      commits(last: 40) {
        totalCount
        nodes { commit { oid messageHeadline committedDate url author { name user { login } } } }
      }
      comments(last: 40) {
        totalCount
        nodes { id author { login } body createdAt url isMinimized }
      }
      reviews(last: 40) {
        totalCount
        nodes { id author { login } body state submittedAt url }
      }
      reviewThreads(last: 20) {
        totalCount
        nodes {
          id
          isResolved
          path
          comments(first: 8) {
            totalCount
            nodes { id author { login } body createdAt url path line originalLine isMinimized }
          }
        }
      }
    }
  }
}
`;

type GraphqlComment = {
  id?: string;
  author?: { login?: string } | null;
  body?: string;
  createdAt?: string;
  url?: string;
  isMinimized?: boolean;
  path?: string;
  line?: number | null;
  originalLine?: number | null;
};

function actor(author: { login?: string } | null | undefined): string {
  return author?.login?.trim() ?? "";
}

function commentId(kind: string, id: string | undefined, author: string, createdAt: string): string {
  return id?.trim() || `${kind}:${author}:${createdAt}`;
}

function mappedComment(comment: GraphqlComment, kind: string, fallbackPath = "", resolved = false) {
  if (comment.isMinimized) return null;
  const author = actor(comment.author);
  const createdAt = comment.createdAt?.trim() ?? "";
  return {
    id: commentId(kind, comment.id, author, createdAt),
    kind,
    author,
    authorAvatarUrl: githubAvatarUrl(author),
    body: comment.body ?? "",
    createdAt,
    url: comment.url ?? "",
    state: "",
    path: comment.path?.trim() || fallbackPath,
    line: comment.line ?? comment.originalLine ?? null,
    resolved,
    threadId: "",
    replies: [] as unknown[],
  };
}

function truncated(nodes: { totalCount?: number; nodes?: unknown[] } | undefined): boolean {
  return (nodes?.nodes?.length ?? 0) < (nodes?.totalCount ?? 0);
}

export async function githubWorkItemThread(
  cwd: string,
  repoValue: string,
  kindValue: unknown,
  numberValue: unknown,
) {
  const kind = validKind(kindValue);
  const [owner, name] = splitGithubRepo(repoValue);
  const number = positiveNumber(numberValue);
  const query = kind === "pr" ? PR_THREAD_QUERY : ISSUE_THREAD_QUERY;
  const json = await gh(cwd, [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-F",
    `owner=${owner}`,
    "-F",
    `name=${name}`,
    "-F",
    `number=${number}`,
  ]);
  const envelope = JSON.parse(json) as any;
  const graphqlError = envelope.errors?.find((error: { message?: string }) => error.message)?.message;
  const repository = envelope.data?.repository;
  if (!repository) throw new Error(graphqlError ?? "GitHub item not found");
  let comments: any[] = [];
  let commits: any[] = [];
  let isTruncated = false;
  let reviewDecision = "";
  let baseRefName = "";
  let headRefName = "";
  if (kind === "pr") {
    const pull = repository.pullRequest;
    if (!pull) throw new Error(graphqlError ?? "GitHub pull request not found");
    reviewDecision = pull.reviewDecision ?? "";
    baseRefName = pull.baseRefName ?? "";
    headRefName = pull.headRefName ?? "";
    isTruncated ||= truncated(pull.commits);
    commits = (pull.commits?.nodes ?? []).flatMap((node: any) => {
      const commit = node.commit;
      if (!commit?.oid || !commit.committedDate) return [];
      const author = commit.author?.user?.login || commit.author?.name || "";
      return [{
        oid: commit.oid,
        messageHeadline: commit.messageHeadline ?? "",
        author,
        committedDate: commit.committedDate,
        url: commit.url ?? "",
      }];
    });
    isTruncated ||= truncated(pull.comments) || truncated(pull.reviews) || truncated(pull.reviewThreads);
    comments.push(...(pull.comments?.nodes ?? []).map((comment: GraphqlComment) => mappedComment(comment, "comment")).filter(Boolean));
    comments.push(...(pull.reviews?.nodes ?? []).flatMap((review: any) => {
      const state = String(review.state ?? "").trim().toUpperCase();
      if (!state || state === "PENDING" || (state === "COMMENTED" && !String(review.body ?? "").trim())) return [];
      const createdAt = String(review.submittedAt ?? "").trim();
      if (!createdAt) return [];
      const author = actor(review.author);
      return [{
        id: commentId("review", review.id, author, createdAt),
        kind: "review",
        author,
        authorAvatarUrl: githubAvatarUrl(author),
        body: review.body ?? "",
        createdAt,
        url: review.url ?? "",
        state,
        path: "",
        line: null,
        resolved: false,
        threadId: "",
        replies: [],
      }];
    }));
    comments.push(...(pull.reviewThreads?.nodes ?? []).flatMap((thread: any) => {
      const mapped = (thread.comments?.nodes ?? [])
        .map((comment: GraphqlComment) => mappedComment(comment, "review_comment", thread.path ?? "", thread.isResolved === true))
        .filter(Boolean);
      const first = mapped.shift();
      if (!first) return [];
      first.threadId = thread.id ?? "";
      first.replies = mapped.map((reply: any) => ({ ...reply, threadId: thread.id ?? "" }));
      return [first];
    }));
  } else {
    const issue = repository.issue;
    if (!issue) throw new Error(graphqlError ?? "GitHub issue not found");
    isTruncated ||= truncated(issue.comments);
    comments = (issue.comments?.nodes ?? []).map((comment: GraphqlComment) => mappedComment(comment, "comment")).filter(Boolean);
  }
  comments.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
  return { comments, commits, truncated: isTruncated, reviewDecision, baseRefName, headRefName };
}

const REVIEW_REPLY_MUTATION = `
mutation InboxReviewReply($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { url }
  }
}
`;

async function withBodyFile<T>(body: string, run: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "ai-id-comment-"));
  const file = join(dir, "comment.md");
  try {
    await writeFile(file, body, { mode: 0o600 });
    return await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function githubWorkItemComment(
  cwd: string,
  repoValue: string,
  kindValue: unknown,
  numberValue: unknown,
  bodyValue: unknown,
  inReplyToValue: unknown,
): Promise<string> {
  const kind = validKind(kindValue);
  const repo = githubRepo(repoValue);
  const number = positiveNumber(numberValue);
  const body = String(bodyValue ?? "").trim();
  if (!body) throw new Error("Comment cannot be empty");
  const inReplyTo = String(inReplyToValue ?? "").trim();
  return withBodyFile(body, async (path) => {
    if (inReplyTo) {
      if (!/^[\w=-]{1,255}$/.test(inReplyTo)) throw new Error("Invalid review thread");
      const json = await gh(cwd, [
        "api",
        "graphql",
        "-f",
        `query=${REVIEW_REPLY_MUTATION}`,
        "-F",
        `threadId=${inReplyTo}`,
        "-F",
        `body=@${path}`,
      ]);
      const value = JSON.parse(json) as any;
      const message = value.errors?.[0]?.message;
      if (message) throw new Error(message);
      const url = value.data?.addPullRequestReviewThreadReply?.comment?.url;
      if (typeof url === "string" && url.startsWith("http")) return url;
      throw new Error("GitHub did not return a comment URL");
    }
    const output = await gh(cwd, [
      kind,
      "comment",
      String(number),
      "--repo",
      repo,
      "--body-file",
      path,
    ]);
    const url = output.split(/\r?\n/).reverse().find((line) => /^https?:\/\//.test(line.trim()));
    if (!url) throw new Error("GitHub did not return a comment URL");
    return url.trim();
  });
}

export async function githubPrAction(
  cwd: string,
  repoValue: string,
  numberValue: unknown,
  actionValue: unknown,
) {
  const repo = githubRepo(repoValue);
  const number = positiveNumber(numberValue);
  const action = String(actionValue ?? "");
  const args =
    action === "merge" ? ["pr", "merge", String(number), "--repo", repo, "--merge"] :
    action === "squash" ? ["pr", "merge", String(number), "--repo", repo, "--squash"] :
    action === "rebase" ? ["pr", "merge", String(number), "--repo", repo, "--rebase"] :
    action === "draft" ? ["pr", "ready", String(number), "--repo", repo, "--undo"] :
    action === "ready" ? ["pr", "ready", String(number), "--repo", repo] :
    action === "close" ? ["pr", "close", String(number), "--repo", repo] :
    action === "reopen" ? ["pr", "reopen", String(number), "--repo", repo] :
    null;
  if (!args) throw new Error("Unknown GitHub pull request action");
  await gh(cwd, args, true);
  return githubWorkItem(cwd, repo, "pr", number);
}

export async function githubPrDiff(
  cwd: string,
  repoValue: string,
  numberValue: unknown,
  fullContext: unknown,
) {
  const repo = githubRepo(repoValue);
  const number = positiveNumber(numberValue);
  const meta = JSON.parse(await gh(cwd, [
    "pr",
    "view",
    String(number),
    "--repo",
    repo,
    "--json",
    "files,additions,deletions,baseRefName,baseRefOid,headRefOid",
  ])) as {
    files?: { path?: string; additions?: number; deletions?: number }[];
    additions?: number;
    deletions?: number;
    baseRefName?: string;
    baseRefOid?: string;
    headRefOid?: string;
  };
  let patch = "";
  let truncated = false;
  if (fullContext === true) {
    if (!/^[0-9a-f]{40}$/i.test(meta.baseRefOid ?? ""))
      throw new Error("GitHub did not return this pull request's base revision");
    const baseRef = /^[\w./-]+$/.test(meta.baseRefName ?? "")
      ? `refs/heads/${meta.baseRefName}`
      : String(meta.baseRefOid);
    await git(cwd, [
      "fetch",
      "--no-tags",
      `https://github.com/${repo}.git`,
      `refs/pull/${number}/head:refs/ai-id/pr/${number}`,
      baseRef,
    ], true);
    try {
      const mergeBase = (await git(cwd, [
        "merge-base",
        String(meta.baseRefOid),
        `refs/ai-id/pr/${number}`,
      ], true)).trim();
      patch = await git(cwd, [
        "diff",
        "--no-ext-diff",
        "--no-color",
        "--unified=1000000",
        mergeBase,
        `refs/ai-id/pr/${number}`,
      ], true);
    } catch {
      truncated = true;
    }
    if (patch.length > 4 * 1024 * 1024) {
      patch = "";
      truncated = true;
    }
  } else {
    try {
      patch = await gh(cwd, ["pr", "diff", String(number), "--repo", repo], true);
      if (patch.length > 4 * 1024 * 1024) {
        patch = "";
        truncated = true;
      }
    } catch {
      truncated = true;
    }
  }
  const files = (meta.files ?? []).map((file) => ({
    path: file.path ?? "",
    additions: file.additions ?? 0,
    deletions: file.deletions ?? 0,
  }));
  return {
    additions: meta.additions ?? files.reduce((sum, file) => sum + file.additions, 0),
    deletions: meta.deletions ?? files.reduce((sum, file) => sum + file.deletions, 0),
    files,
    patch,
    truncated,
  };
}

function checkConclusionState(value: string): string {
  switch (value.trim().toUpperCase()) {
    case "SUCCESS": return "pass";
    case "FAILURE":
    case "ERROR":
    case "TIMED_OUT":
    case "ACTION_REQUIRED":
    case "STARTUP_FAILURE": return "fail";
    case "QUEUED":
    case "IN_PROGRESS":
    case "PENDING":
    case "WAITING":
    case "REQUESTED": return "pending";
    case "NEUTRAL":
    case "SKIPPED": return "skipping";
    case "CANCELLED": return "cancel";
    default: return "unknown";
  }
}

function checkState(status: string, conclusion: string): string {
  switch (status.trim().toUpperCase()) {
    case "QUEUED":
    case "IN_PROGRESS":
    case "PENDING":
    case "WAITING":
    case "REQUESTED": return "pending";
    case "COMPLETED":
    case "": return checkConclusionState(conclusion);
    default: return "unknown";
  }
}

export async function githubPrChecks(
  cwd: string,
  repoValue: string,
  numberValue: unknown,
) {
  const repo = githubRepo(repoValue);
  const number = positiveNumber(numberValue);
  const row = JSON.parse(await gh(cwd, [
    "pr",
    "view",
    String(number),
    "--repo",
    repo,
    "--json",
    "headRefOid,statusCheckRollup",
  ])) as any;
  const checks = (row.statusCheckRollup ?? []).map((check: any) => {
    const statusContext = check.__typename === "StatusContext" || (!check.__typename && check.context);
    if (statusContext) {
      return {
        name: check.context ?? "",
        workflow: "",
        state: checkConclusionState(check.state ?? ""),
        url: check.targetUrl || null,
        startedAt: check.createdAt || null,
        completedAt: null,
      };
    }
    return {
      name: check.name ?? "",
      workflow: check.workflowName ?? "",
      state: checkState(check.status ?? "", check.conclusion ?? ""),
      url: check.detailsUrl || null,
      startedAt: check.startedAt || null,
      completedAt: check.completedAt || null,
    };
  });
  return { headOid: row.headRefOid ?? "", checks };
}

export async function githubCheckDetails(cwd: string, repoValue: string, jobIdValue: unknown) {
  const [owner, name] = splitGithubRepo(repoValue);
  const jobId = String(jobIdValue ?? "");
  if (
    ![owner, name].every((part) => part !== "." && part !== ".." && /^[\w.-]+$/.test(part)) ||
    !/^[1-9]\d*$/.test(jobId)
  )
    throw new Error("Invalid GitHub repository or job ID");
  const prefix = `repos/${owner}/${name}`;
  const job = JSON.parse(await gh(cwd, ["api", "--hostname", "github.com", `${prefix}/actions/jobs/${jobId}`])) as any;
  if (String(job.id) !== jobId) throw new Error("GitHub returned a different job");
  const details = {
    steps: (job.steps ?? []).map((step: any) => ({
      name: step.name ?? "",
      state: checkState(step.status ?? "", step.conclusion ?? ""),
      startedAt: step.started_at ?? step.startedAt ?? null,
      completedAt: step.completed_at ?? step.completedAt ?? null,
    })),
    annotations: [] as { path: string; line: number; message: string; level: string }[],
    notice: null as string | null,
  };
  const checkPrefix = `https://api.github.com/${prefix}/check-runs/`;
  const checkId = String(job.check_run_url ?? "").startsWith(checkPrefix)
    ? String(job.check_run_url).slice(checkPrefix.length)
    : "";
  if (!/^\d+$/.test(checkId)) {
    details.notice = "Error annotations are unavailable. View the full log on GitHub.";
    return details;
  }
  try {
    const annotations = JSON.parse(await gh(cwd, [
      "api",
      "--hostname",
      "github.com",
      `${prefix}/check-runs/${checkId}/annotations?per_page=100`,
    ])) as any[];
    details.annotations = annotations.map((annotation) => ({
      path: annotation.path ?? "",
      line: annotation.start_line ?? annotation.startLine ?? 0,
      message: annotation.message ?? "",
      level: annotation.annotation_level ?? annotation.annotationLevel ?? "",
    }));
    if (annotations.length === 100)
      details.notice = "Showing the first 100 annotations. View the full log on GitHub for more.";
  } catch {
    details.notice = "Could not load error annotations. View the full log on GitHub.";
  }
  return details;
}

function gitUrlName(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  const name = trimmed.split(/[/:]/).pop()?.trim() ?? "";
  if (!name || name === "." || name === ".." || /[\\/]/.test(name))
    throw new Error("Could not infer repository name from URL");
  return name;
}

export async function cloneRepo(urlValue: unknown, parent: string): Promise<string> {
  const url = String(urlValue ?? "").trim();
  if (!/^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/.test(url))
    throw new Error("Enter an https, ssh, or git URL");
  const destination = join(parent, gitUrlName(url));
  await exec("git", ["clone", "--", url, destination], {
    env: githubGitEnv(),
    timeout: 10 * 60_000,
    maxBuffer: MAX_BUFFER,
  }).catch((error) => {
    throw new Error(errorText(error));
  });
  return destination;
}
