import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { githubStatus, withGithubToken } from "./github";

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
[ "$GH_TOKEN" = '${token}' ] && [ "$GITHUB_TOKEN" = '${token}' ] && [ -n "$GIT_CONFIG_VALUE_0" ] && echo ok || exit 1
`,
    { mode: 0o700 },
  );
  path = process.env.PATH;
  process.env.PATH = `${directory}:${path ?? ""}`;
});

afterEach(async () => {
  process.env.PATH = path;
  await rm(directory, { recursive: true, force: true });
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
