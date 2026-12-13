import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRefused, assertGitAllowed, execGit, isRefArg } from "../src/exec.ts";
import { MergeCache, branchFromCell, isBranchMerged } from "../src/git.ts";

describe("git allowlist", () => {
  test("allows the read-only forms", () => {
    expect(() => assertGitAllowed(["rev-parse", "--verify", "-q", "refs/heads/feat/x^{commit}"])).not.toThrow();
    expect(() => assertGitAllowed(["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])).not.toThrow();
    expect(() => assertGitAllowed(["merge-base", "--is-ancestor", "refs/heads/a", "refs/remotes/origin/main"])).not.toThrow();
  });
  const refused = [
    ["fetch"], ["pull"], ["push"], ["merge", "x"], ["reset", "--hard"], ["checkout", "main"], ["branch", "-d", "x"],
    ["branch", "-D", "x"], ["worktree", "remove", "x"], ["gc"], ["config", "x", "y"], ["update-ref", "refs/heads/x", "y"],
    ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/x"], // the write form
    ["rev-parse", "--git-dir"], ["rev-parse", "HEAD"], ["merge-base", "a", "b"],
    ["merge-base", "--is-ancestor", "--upload-pack=x", "refs/heads/a"], ["rev-parse", "refs/heads/../../x"], [],
  ];
  for (const a of refused) test(`refuses ${JSON.stringify(a)}`, () => expect(() => assertGitAllowed(a)).toThrow(CommandRefused));
  test("refs only", () => {
    expect(isRefArg("refs/heads/feat/a-b.c")).toBe(true);
    expect(isRefArg("--exec=x")).toBe(false);
    expect(isRefArg("refs/heads/a..b")).toBe(false);
  });
  test("execGit refuses a relative repo", () => {
    expect(() => execGit("relative", ["rev-parse", "--verify", "-q", "refs/heads/main"])).toThrow(CommandRefused);
  });
});

describe("branchFromCell", () => {
  test("cells from real runs.md files", () => {
    expect(branchFromCell("creator-finder")).toBe("creator-finder");
    expect(branchFromCell("hotfix/live-chat-toggle")).toBe("hotfix/live-chat-toggle");
    expect(branchFromCell("dev (main checkout, read-only)")).toBe("dev");
    expect(branchFromCell("(main checkout, read-only)")).toBeNull();
    expect(branchFromCell("main+dev (example/demo-web)")).toBeNull();
    expect(branchFromCell("-")).toBeNull();
    expect(branchFromCell("origin")).toBeNull();
    expect(branchFromCell("")).toBeNull();
    expect(branchFromCell("--upload-pack=x")).toBeNull();
  });
});

// A real throwaway repo: main, a merged branch, an open branch, a fresh branch.
let repo = "";
function git(...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", repo, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}
beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "fv-git-"));
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a"), "1");
  git("add", "a");
  git("commit", "-q", "-m", "one");
  git("checkout", "-q", "-b", "feat/merged");
  writeFileSync(join(repo, "b"), "2");
  git("add", "b");
  git("commit", "-q", "-m", "two");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "merge", "feat/merged");
  git("checkout", "-q", "-b", "feat/open");
  writeFileSync(join(repo, "c"), "3");
  git("add", "c");
  git("commit", "-q", "-m", "three");
  git("checkout", "-q", "main");
  git("branch", "feat/fresh");
});

describe("isBranchMerged (real repo)", () => {
  test("merged branch", async () => {
    expect(await isBranchMerged(execGit, repo, "feat/merged")).toMatchObject({ merged: true, target: "main" });
  });
  test("open branch", async () => {
    expect(await isBranchMerged(execGit, repo, "feat/open")).toMatchObject({ merged: false });
  });
  test("a fresh branch with no commits of its own is not merged", async () => {
    expect(await isBranchMerged(execGit, repo, "feat/fresh")).toMatchObject({ merged: false });
  });
  test("the target and other long-lived branches are never merged", async () => {
    expect(await isBranchMerged(execGit, repo, "main")).toMatchObject({ merged: false });
    git("branch", "dev", "feat/merged");
    expect(await isBranchMerged(execGit, repo, "dev")).toMatchObject({ merged: false, reason: "dev is a long-lived branch" });
    expect(await isBranchMerged(execGit, repo, "dev (main checkout, read-only)")).toMatchObject({ merged: false });
  });
  test("missing branch, repo or cell", async () => {
    expect((await isBranchMerged(execGit, repo, "nope")).merged).toBe(false);
    expect((await isBranchMerged(execGit, "/nonexistent/repo", "feat/merged")).merged).toBe(false);
    expect((await isBranchMerged(execGit, null, "feat/merged")).merged).toBe(false);
    expect((await isBranchMerged(execGit, repo, "(main checkout)")).merged).toBe(false);
  });
});

describe("MergeCache", () => {
  test("answers from cache until the runs.md version changes", async () => {
    let calls = 0;
    const fake = async (_r: string, args: readonly string[]) => {
      calls++;
      const ok = args[0] !== "symbolic-ref";
      return { ok, code: ok ? 0 : 1, stdout: args[0] === "rev-parse" ? `${args[3]}\n` : "", stderr: "", timedOut: false };
    };
    const cache = new MergeCache(fake, 60_000);
    expect(cache.peek("/r", "feat/x", 1, 0)).toBeNull(); // pending, never blocks
    await cache.idle();
    expect(cache.peek("/r", "feat/x", 1, 1)?.merged).toBe(true);
    const before = calls;
    cache.peek("/r", "feat/x", 1, 2);
    await cache.idle();
    expect(calls).toBe(before); // cached
    cache.peek("/r", "feat/x", 2, 3); // runs.md changed
    await cache.idle();
    expect(calls).toBeGreaterThan(before);
  });
});
