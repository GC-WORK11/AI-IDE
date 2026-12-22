import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { githubGhEnv, githubGitEnv, githubPrAction, githubPrChecks, githubPrDiff, githubStatus, githubWorkItemComment, gh as githubGh, githubWorkItemThread, githubWorkItems, withGithubToken } from "./github";

const token = "gho_test_token_12345678901234567890";
let directory: string;
let path: string | undefined;

beforeEach(async () => {
  directory = join(tmpdir(), `aiid-github-${process.pid}-${Date.now()}`);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "gh"),
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'gh version test'; exit 0; fi
[ "$GH_TOKEN" = '${token}' ] && [ "$GITHUB_TOKEN" = '${token}' ] && echo ok || exit 1
`,
    { mode: 0o700 },
  );
  path = process.env.PATH;
  process.env.PATH = `${directory}:${path ?? ""}`;
});

afterEach(async () => {
  process.env.PATH = path;
  await rm(directory, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

it("scopes an OAuth token to one GitHub child environment", async () => {
  await expect(githubStatus()).resolves.toMatchObject({ authenticated: false });
  await expect(withGithubToken(token, () => githubStatus())).resolves.toMatchObject({
    installed: true,
    authenticated: true,
    connected: true,
  });
  await expect(githubStatus()).resolves.toMatchObject({ authenticated: false });
});

it("rejects malformed request credentials", async () => {
  await expect(withGithubToken("bad token", async () => null)).rejects.toThrow("Invalid GitHub");
});

it("splits request credentials between gh and git child environments", async () => {
  await withGithubToken(token, async () => {
    const gh = githubGhEnv();
    const git = githubGitEnv();
    expect(gh.GH_TOKEN).toBe(token);
    expect(gh.GIT_CONFIG_VALUE_0).toBeUndefined();
    expect(git.GH_TOKEN).toBeUndefined();
    expect(git.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(git.GIT_CONFIG_VALUE_0).toContain(token);
  });
  expect(githubGhEnv().GH_TOKEN).toBeUndefined();
});

it("uses scoped OAuth credentials directly for GitHub inbox reads without gh", async () => {
  const requests: Array<{ url: string; authorization: unknown; accept: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      authorization: headers.get("authorization"),
      accept: headers.get("accept"),
    });
    if (url.includes("/issues?")) {
      return new Response(JSON.stringify([
        {
          number: 7,
          title: "Direct issue",
          html_url: "https://github.com/owner/repo/issues/7",
          state: "open",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:01Z",
          labels: [{ name: "bug", color: "ff0000" }],
          assignees: [{ login: "aman", avatar_url: "https://avatar" }],
        },
      ]), { status: 200 });
    }
    if (url.endsWith("/pulls/7")) {
      if ((headers.get("accept") ?? "").includes("diff"))
        return new Response("diff --git a/a b/a\n", { status: 200 });
      return new Response(JSON.stringify({
        number: 7,
        title: "Direct pull",
        html_url: "https://github.com/owner/repo/pull/7",
        state: "open",
        user: { login: "aman", avatar_url: "https://avatar" },
        base: { ref: "main", sha: "0123456789012345678901234567890123456789" },
        head: { ref: "branch", sha: "1123456789012345678901234567890123456789" },
        additions: 1,
        deletions: 0,
      }), { status: 200 });
    }
    if (url.includes("/pulls/7/files?")) {
      return new Response(JSON.stringify([{ filename: "a", additions: 1, deletions: 0 }]), { status: 200 });
    }
    if (url.endsWith("/graphql")) {
      return new Response(JSON.stringify({
        data: {
          repository: {
            issue: {
              comments: {
                totalCount: 1,
                nodes: [{ id: "c1", author: { login: "aman" }, body: "hello", createdAt: "2026-01-01", url: "https://comment", isMinimized: false }],
              },
            },
          },
        },
      }), { status: 200 });
    }
    return new Response("not found", { status: 404, statusText: "Not Found" });
  }));
  await withGithubToken(token, async () => {
    const rows = await githubWorkItems(".", "owner/repo", "issue", false, "open", "", 10) as any[];
    expect(rows[0]).toMatchObject({
      number: 7,
      title: "Direct issue",
      state: "OPEN",
      labels: [{ name: "bug", color: "ff0000" }],
    });
    const thread = await githubWorkItemThread(".", "owner/repo", "issue", 7) as any;
    expect(thread.comments[0]).toMatchObject({ author: "aman", body: "hello" });
    const diff = await githubPrDiff(".", "owner/repo", 7, false) as any;
    expect(diff.patch).toContain("diff --git");
    expect(diff.files).toEqual([{ path: "a", additions: 1, deletions: 0 }]);
  });
  expect(requests[0]?.authorization).toBe(`Bearer ${token}`);
  expect(requests.some((request) => request.url.includes("/issues?state=open"))).toBe(true);
  expect(requests.some((request) => request.url.endsWith("/graphql"))).toBe(true);
});

it("uses scoped OAuth credentials directly for GitHub comments and pull-request actions", async () => {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.endsWith("/issues/7/comments"))
      return new Response(JSON.stringify({ html_url: "https://github.com/owner/repo/issues/7#issuecomment-1" }), { status: 201 });
    if (url.endsWith("/pulls/7") && init?.method === "PATCH")
      return new Response(JSON.stringify({ state: "closed" }), { status: 200 });
    if (url.endsWith("/pulls/7")) {
      return new Response(JSON.stringify({
        number: 7,
        title: "Direct pull",
        html_url: "https://github.com/owner/repo/pull/7",
        state: "closed",
        user: { login: "aman" },
        labels: [],
        assignees: [],
      }), { status: 200 });
    }
    return new Response("not found", { status: 404, statusText: "Not Found" });
  }));
  await withGithubToken(token, async () => {
    const url = await githubWorkItemComment(".", "owner/repo", "issue", 7, "A comment", "");
    expect(url).toBe("https://github.com/owner/repo/issues/7#issuecomment-1");
    const row = await githubPrAction(".", "owner/repo", 7, "close") as any;
    expect(row).toMatchObject({ number: 7, state: "CLOSED" });
  });
  expect(calls.find((call) => call.url.endsWith("/issues/7/comments"))).toMatchObject({
    method: "POST",
    body: { body: "A comment" },
  });
  expect(calls.find((call) => call.url.endsWith("/pulls/7") && call.method === "PATCH")?.body).toEqual({ state: "closed" });
});

it("creates pull requests through the direct GitHub API when browser auth is scoped", async () => {
  const repo = join(directory, "repo");
  await mkdir(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/owner/repo.git"], { cwd: repo });
  const calls: Array<{ url: string; method: string; body: any }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(JSON.stringify({ html_url: "https://github.com/owner/repo/pull/9" }), { status: 201 });
  }));
  const output = await withGithubToken(token, () => githubGh(repo, [
    "pr", "create", "--title", "Title", "--body", "Body", "--base", "main", "--head", "branch",
  ]));
  expect(output).toBe("https://github.com/owner/repo/pull/9");
  expect(calls[0]).toMatchObject({
    url: "https://api.github.com/repos/owner/repo/pulls",
    method: "POST",
    body: { title: "Title", body: "Body", base: "main", head: "branch" },
  });
});

it("resolves the current branch pull request through the direct GitHub API", async () => {
  const repo = join(directory, "branch-repo");
  await mkdir(repo);
  execFileSync("git", ["init", "-q", "-b", "feature"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/owner/repo.git"], { cwd: repo });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/pulls?state=open&head=")) {
      expect(decodeURIComponent(url)).toContain("head=owner:feature");
      return new Response(JSON.stringify([{
        number: 11,
        title: "Branch pull",
        html_url: "https://github.com/owner/repo/pull/11",
        state: "open",
      }]), { status: 200 });
    }
    if (url.includes("/pulls/11/files?"))
      return new Response(JSON.stringify([{ filename: "branch-file", additions: 2, deletions: 1 }]), { status: 200 });
    return new Response("not found", { status: 404, statusText: "Not Found" });
  }));
  const output = await withGithubToken(token, () => githubGh(repo, [
    "pr", "view", "--json", "number,title,url,state,files",
  ]));
  expect(JSON.parse(output)).toMatchObject({
    number: 11,
    title: "Branch pull",
    url: "https://github.com/owner/repo/pull/11",
    state: "OPEN",
    files: [{ path: "branch-file", additions: 2, deletions: 1 }],
  });
});

it("fills pull request metadata from commits through the direct GitHub API", async () => {
  const repo = join(directory, "fill-repo");
  await mkdir(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  await writeFile(join(repo, "file.txt"), "base");
  execFileSync("git", ["add", "file.txt"], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "Base"], { cwd: repo });
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/owner/repo.git"], { cwd: repo });
  execFileSync("git", ["checkout", "-qb", "feature"], { cwd: repo });
  await writeFile(join(repo, "file.txt"), "change");
  execFileSync("git", ["commit", "-qam", "Direct title", "-m", "Direct body"], { cwd: repo });
  const calls: Array<{ url: string; method: string; body: any }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.endsWith("/repos/owner/repo") && !init?.method?.includes("POST"))
      return new Response(JSON.stringify({ full_name: "owner/repo", default_branch: "main" }), { status: 200 });
    if (url.endsWith("/repos/owner/repo/pulls"))
      return new Response(JSON.stringify({ html_url: "https://github.com/owner/repo/pull/10" }), { status: 201 });
    return new Response("not found", { status: 404, statusText: "Not Found" });
  }));
  const output = await withGithubToken(token, () => githubGh(repo, ["pr", "create", "--fill"]));
  expect(output).toBe("https://github.com/owner/repo/pull/10");
  expect(calls.find((call) => call.method === "POST")?.body).toEqual({
    title: "Direct title",
    body: "Direct body",
    base: "main",
    head: "feature",
  });

  await mkdir(join(repo, ".github"), { recursive: true });
  await writeFile(join(repo, ".github", "pull_request_template.md"), "Template body");
  await withGithubToken(token, () => githubGh(repo, ["pr", "create", "--fill"]));
  expect(calls.filter((call) => call.method === "POST").at(-1)?.body).toEqual({
    title: "Direct title",
    body: "Direct body",
    base: "main",
    head: "feature",
  });

  await withGithubToken(token, () => githubGh(repo, [
    "pr", "create", "--fill", "--title", "Explicit title", "--base", "main", "--head", "feature",
  ]));
  expect(calls.filter((call) => call.method === "POST").at(-1)?.body).toEqual({
    title: "Explicit title",
    body: "Direct body",
    base: "main",
    head: "feature",
  });

  const baseRevision = execFileSync("git", ["rev-parse", "origin/main"], { cwd: repo, encoding: "utf8" }).trim();
  execFileSync("git", ["update-ref", "refs/remotes/origin/develop", baseRevision], { cwd: repo });
  execFileSync("git", ["config", "branch.feature.gh-merge-base", "develop"], { cwd: repo });
  await withGithubToken(token, () => githubGh(repo, ["pr", "create", "--fill"]));
  expect(calls.filter((call) => call.method === "POST").at(-1)?.body).toMatchObject({
    base: "develop",
    head: "feature",
  });
});

it("flattens direct GraphQL check workflow names into the gh status shape", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.endsWith("/pulls/7") && !headers.get("accept")?.includes("diff")) {
      return new Response(JSON.stringify({
        number: 7,
        title: "Pull",
        state: "open",
        html_url: "https://github.com/owner/repo/pull/7",
        head: { sha: "0123456789012345678901234567890123456789" },
      }), { status: 200 });
    }
    if (url.endsWith("/graphql")) {
      return new Response(JSON.stringify({
        data: {
          repository: {
            object: {
              statusCheckRollup: {
                contexts: {
                  nodes: [{
                    __typename: "CheckRun",
                    name: "test",
                    checkSuite: { workflowRun: { workflow: { name: "CI" } } },
                    status: "COMPLETED",
                    conclusion: "SUCCESS",
                    startedAt: "2026-01-01",
                    completedAt: "2026-01-02",
                    detailsUrl: "https://details",
                  }],
                },
              },
            },
          },
        },
      }), { status: 200 });
    }
    return new Response("not found", { status: 404, statusText: "Not Found" });
  }));
  const checks = await withGithubToken(token, () => githubPrChecks(".", "owner/repo", 7)) as any;
  expect(checks.checks).toEqual([{
    name: "test",
    workflow: "CI",
    state: "pass",
    url: "https://details",
    startedAt: "2026-01-01",
    completedAt: "2026-01-02",
  }]);
});

it("reports scoped browser auth as authenticated when gh is absent", async () => {
  const empty = join(directory, "empty-bin");
  await mkdir(empty);
  process.env.PATH = empty;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ login: "aman" }), { status: 200 })));
  await expect(withGithubToken(token, () => githubStatus())).resolves.toEqual({
    connected: true,
    installed: false,
    authenticated: true,
  });
});

it("bounds oversized direct pull-request diff downloads", async () => {
  const large = `diff --git a/a b/a\n${"é".repeat(3 * 1024 * 1024)}`;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const accept = new Headers(init?.headers).get("accept") ?? "";
    if (url.endsWith("/pulls/7") && accept.includes("diff"))
      return new Response(large, { status: 200 });
    if (url.endsWith("/pulls/7")) {
      return new Response(JSON.stringify({
        number: 7,
        title: "Pull",
        state: "open",
        html_url: "https://github.com/owner/repo/pull/7",
      }), { status: 200 });
    }
    if (url.includes("/pulls/7/files?"))
      return new Response(JSON.stringify([]), { status: 200 });
    return new Response("not found", { status: 404, statusText: "Not Found" });
  }));
  const diff = await withGithubToken(token, () => githubPrDiff(".", "owner/repo", 7, false)) as any;
  expect(diff.truncated).toBe(true);
  expect(diff.patch).toBe("");
});

it("surfaces direct GraphQL mutation errors", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/pulls/7") && init?.method !== "PATCH")
      return new Response(JSON.stringify({ node_id: "PR_id" }), { status: 200 });
    if (url.endsWith("/graphql"))
      return new Response(JSON.stringify({ errors: [{ message: "permission denied" }] }), { status: 200 });
    return new Response("not found", { status: 404, statusText: "Not Found" });
  }));
  await expect(withGithubToken(token, () => githubPrAction(".", "owner/repo", 7, "ready")))
    .rejects.toThrow("permission denied");
});

it("maps merged pull-request list states from REST merged metadata", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([{
    number: 8,
    title: "Merged",
    html_url: "https://github.com/owner/repo/pull/8",
    state: "closed",
    merged_at: "2026-01-01T00:00:00Z",
  }]), { status: 200 })));
  const rows = await withGithubToken(token, () => githubWorkItems(".", "owner/repo", "pr", false, "all", "", 10)) as any[];
  expect(rows[0].state).toBe("MERGED");
});

it("paginates mixed issue lists until enough real issues are visible", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (/[?&]page=1(?:&|$)/.test(url)) {
      return new Response(JSON.stringify(Array.from({ length: 100 }, (_, index) => ({
        number: index + 1,
        title: "Pull",
        pull_request: {},
      }))), { status: 200 });
    }
    return new Response(JSON.stringify([{ number: 101, title: "Real issue", state: "open" }]), { status: 200 });
  }));
  const rows = await withGithubToken(token, () => githubWorkItems(".", "owner/repo", "issue", false, "open", "", 1)) as any[];
  expect(rows[0].number).toBe(101);
  expect(urls.some((url) => url.includes("page=2"))).toBe(true);
});

it("does not inject default state when search has an explicit state qualifier", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  }));
  await withGithubToken(token, () => githubWorkItems(".", "owner/repo", "issue", false, "open", "is:closed regression", 10));
  const query = decodeURIComponent(new URL(urls[0]).searchParams.get("q") ?? "");
  expect(query).toContain("is:closed regression");
  expect(query).not.toContain("is:open");
});

it("paginates direct GraphQL status check rollups", async () => {
  let graphQLOrder = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/pulls/7") && !new Headers(init?.headers).get("accept")?.includes("diff")) {
      return new Response(JSON.stringify({
        number: 7,
        title: "Pull",
        state: "open",
        html_url: "https://github.com/owner/repo/pull/7",
        head: { sha: "0123456789012345678901234567890123456789" },
      }), { status: 200 });
    }
    if (url.endsWith("/graphql")) {
      graphQLOrder++;
      const first = graphQLOrder === 1;
      return new Response(JSON.stringify({
        data: {
          repository: {
            object: {
              statusCheckRollup: {
                contexts: {
                  nodes: Array.from({ length: first ? 100 : 1 }, (_, index) => ({
                    __typename: "CheckRun",
                    name: `check-${first ? index + 1 : 101}`,
                    checkSuite: { workflowRun: { workflow: { name: "CI" } } },
                    status: "COMPLETED",
                    conclusion: "SUCCESS",
                  })),
                  pageInfo: first ? { hasNextPage: true, endCursor: "cursor-1" } : { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        },
      }), { status: 200 });
    }
    return new Response("not found", { status: 404, statusText: "Not Found" });
  }));
  const checks = await withGithubToken(token, () => githubPrChecks(".", "owner/repo", 7)) as any;
  expect(checks.checks).toHaveLength(101);
  expect(graphQLOrder).toBe(2);
});
