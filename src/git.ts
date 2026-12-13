// Finished rule (b): is the worker's branch already merged into its target
// branch in the local repo? Local, read-only git only. No fetch, no network.
// A failed or slow check means "not merged".

import { execGit, type ExecResult } from "./exec.ts";

export type GitRunner = (repo: string, args: readonly string[]) => Promise<ExecResult>;

export interface MergeAnswer {
  merged: boolean;
  target: string | null;
  reason: string;
}

/**
 * The branch name from a runs.md branch cell. The cell is free text, for
 * example "creator-finder" or "dev (main checkout, read-only)". Take the first
 * word and accept it only if it looks like a plain branch name.
 */
export function branchFromCell(cell: string): string | null {
  const first = cell.trim().split(/\s+/)[0] ?? "";
  if (!first || first.startsWith("-") || first.startsWith("(")) return null;
  if (!/^[A-Za-z0-9._\/-]+$/.test(first)) return null;
  if (first.includes("..") || first.includes("//") || first.endsWith("/") || first.endsWith(".lock")) return null;
  if (["-", "none", "n/a", "origin", "head"].includes(first.toLowerCase())) return null;
  return first;
}

async function refExists(git: GitRunner, repo: string, ref: string): Promise<boolean | null> {
  const r = await git(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  if (r.timedOut) return null;
  return r.ok;
}

async function refSha(git: GitRunner, repo: string, ref: string): Promise<string | null> {
  const r = await git(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  return r.ok ? r.stdout.trim() : null;
}

/** Target branch: the local origin/HEAD if set, else "main" (runs.md has no target column). */
export async function defaultTarget(git: GitRunner, repo: string): Promise<string> {
  const r = await git(repo, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
  const m = r.ok ? /^refs\/remotes\/origin\/([A-Za-z0-9._\/-]+)\s*$/.exec(r.stdout) : null;
  return m ? m[1] : "main";
}

/**
 * Long-lived branches are not worker branches. After a release, dev is an
 * ancestor of main, but a worker on dev is not finished.
 */
export const LONG_LIVED_BRANCHES = new Set(["main", "master", "dev", "develop", "development", "staging", "production", "prod", "release", "trunk"]);

export async function isBranchMerged(git: GitRunner, repo: string | null, branchCell: string): Promise<MergeAnswer> {
  if (!repo) return { merged: false, target: null, reason: "no repo path in the registry" };
  const branch = branchFromCell(branchCell);
  if (!branch) return { merged: false, target: null, reason: "no usable branch in runs.md" };
  if (LONG_LIVED_BRANCHES.has(branch.toLowerCase())) return { merged: false, target: null, reason: `${branch} is a long-lived branch` };
  try {
    const exists = await refExists(git, repo, `refs/heads/${branch}`);
    if (exists === null) return { merged: false, target: null, reason: "git timed out" };
    if (!exists) return { merged: false, target: null, reason: `branch ${branch} not found locally` };
    const target = await defaultTarget(git, repo);
    if (branch === target) return { merged: false, target, reason: "branch is the target branch" };
    const branchSha = await refSha(git, repo, `refs/heads/${branch}`);
    for (const ref of [`refs/heads/${target}`, `refs/remotes/origin/${target}`]) {
      const tsha = await refSha(git, repo, ref);
      if (!tsha) continue;
      // A new branch that has no commits of its own points at the target tip.
      // That is not "merged", it is "not started".
      if (tsha === branchSha) continue;
      const r = await git(repo, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, ref]);
      if (r.timedOut) return { merged: false, target, reason: "git timed out" };
      if (r.ok) return { merged: true, target, reason: `${branch} merged into ${ref.replace("refs/heads/", "").replace("refs/remotes/", "")}` };
    }
    return { merged: false, target, reason: `${branch} not merged into ${target}` };
  } catch {
    return { merged: false, target: null, reason: "git check failed" };
  }
}

/**
 * Cache of merge answers. An answer is reused until the runs.md version
 * changes or maxAgeMs passes. Checks run in the background, two at a time, so
 * the grid never waits on git.
 */
export class MergeCache {
  private answers = new Map<string, { answer: MergeAnswer; at: number; version: number }>();
  private pending = new Set<string>();
  private queue: Array<() => Promise<void>> = [];
  private active = 0;

  constructor(
    private readonly git: GitRunner = execGit,
    private readonly maxAgeMs = 120_000,
    private readonly concurrency = 2,
  ) {}

  private key(repo: string | null, branch: string) {
    return `${repo ?? ""}\u0000${branch}`;
  }

  /** Cached answer, or null while a check is pending. Starts a check when needed. */
  peek(repo: string | null, branch: string, version: number, now = Date.now()): MergeAnswer | null {
    const k = this.key(repo, branch);
    const hit = this.answers.get(k);
    if (hit && hit.version === version && now - hit.at < this.maxAgeMs) return hit.answer;
    if (!this.pending.has(k)) {
      this.pending.add(k);
      this.enqueue(async () => {
        try {
          const answer = await isBranchMerged(this.git, repo, branch);
          this.answers.set(k, { answer, at: Date.now(), version });
        } finally {
          this.pending.delete(k);
        }
      });
    }
    return hit ? hit.answer : null;
  }

  private enqueue(job: () => Promise<void>) {
    this.queue.push(job);
    this.pump();
  }

  private pump() {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.active++;
      job()
        .catch(() => {})
        .finally(() => {
          this.active--;
          this.pump();
        });
    }
  }

  /** Waits for queued checks (tests). */
  async idle(): Promise<void> {
    while (this.active > 0 || this.queue.length > 0) await Bun.sleep(5);
  }
}
