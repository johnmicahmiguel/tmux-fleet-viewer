// The one place that starts processes. Every command passes an allowlist
// check here before a process starts:
// - tmux: checked by the caller in src/tmux.ts (three read-only verbs, nothing else).
// - git: read-only subcommands only (see GIT_ALLOWED).
// - claude: exactly "agents --json".
// - ps: exactly "-A -o pid=,ppid=".
// - netstat: exactly "-anv -p tcp" (TCP sockets with their pids), for the Ports tab.
// - lsof: exactly "-nP -w -iTCP -sTCP:LISTEN -F pctn" (listening TCP sockets, the
//   fallback) or "-a -nP -w -p <pids> -d cwd -F pcn" (folders and names), for the Ports tab.
// - ps: also "-ww -o pid=,etime=,command= -p <pids>", for the Ports tab.
// tests/source-scan.test.ts fails if any other file starts a process.

export class CommandRefused extends Error {}

export interface ExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** git subcommands that only read. Any other subcommand throws. */
export const GIT_ALLOWED: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  "rev-parse": (a) => a.every((x) => x === "--verify" || x === "-q" || x === "--quiet" || isRefArg(x)),
  "symbolic-ref": (a) => a.length === 2 && (a[0] === "-q" || a[0] === "--quiet") && a[1] === "refs/remotes/origin/HEAD",
  "merge-base": (a) => a.length === 3 && a[0] === "--is-ancestor" && isRefArg(a[1]) && isRefArg(a[2]),
};

/** A ref like refs/heads/feat/x or refs/heads/x^{commit}. Never an option. */
export function isRefArg(x: string): boolean {
  return /^refs\/(heads|remotes)\/[A-Za-z0-9._\/-]+(\^\{commit\})?$/.test(x) && !x.includes("..") && !x.includes("//");
}

export function assertGitAllowed(args: readonly string[]): void {
  const [sub, ...rest] = args;
  const check = sub ? GIT_ALLOWED[sub] : undefined;
  if (!check || !check(rest)) throw new CommandRefused(`git command not allowed: ${args.join(" ")}`);
}

const BASE_ENV: Record<string, string> = {
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
  LANG: "en_US.UTF-8",
  LC_ALL: "en_US.UTF-8",
};

async function run(argv: string[], env: Record<string, string>, timeoutMs: number, cwd?: string): Promise<ExecResult> {
  const proc = Bun.spawn(argv, { env: { ...BASE_ENV, HOME: process.env.HOME ?? "", ...env }, cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  // SIGKILL: a read blocked by macOS folder protection ignores softer signals.
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill(9);
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { ok: code === 0 && !timedOut, code, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

/** tmux, with argv already checked by src/tmux.ts. */
export function execTmux(bin: string, argv: string[], timeoutMs = 4000): Promise<ExecResult> {
  const env: Record<string, string> = {};
  if (process.env.TMUX_TMPDIR) env.TMUX_TMPDIR = process.env.TMUX_TMPDIR;
  return run([bin, ...argv], env, timeoutMs);
}

/** Read-only git in one repo. No pager, no prompts, no optional locks, no fsmonitor. */
export function execGit(repo: string, args: readonly string[], timeoutMs = 3000): Promise<ExecResult> {
  assertGitAllowed(args);
  if (!repo.startsWith("/")) throw new CommandRefused("repo path must be absolute");
  return run(
    ["git", "-C", repo, "--no-pager", "-c", "core.fsmonitor=false", ...args],
    { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
    timeoutMs,
  );
}

export function execClaudeAgents(bin: string, timeoutMs = 8000): Promise<ExecResult> {
  return run([bin, "agents", "--json"], {}, timeoutMs);
}

export function execPs(timeoutMs = 3000): Promise<ExecResult> {
  return run(["/bin/ps", "-A", "-o", "pid=,ppid="], {}, timeoutMs);
}

export const LSOF_BIN = "/usr/sbin/lsof";
const MAX_PIDS = 500;

/** A pid list for lsof -p or ps -p: 1 to 500 positive integers. */
export function assertPids(pids: readonly number[]): string {
  if (pids.length === 0 || pids.length > MAX_PIDS) throw new CommandRefused("pid list must hold 1 to 500 pids");
  for (const p of pids) if (!Number.isSafeInteger(p) || p <= 0 || p > 99_999_999) throw new CommandRefused(`bad pid: ${p}`);
  return pids.join(",");
}

/** Every TCP socket with its pid. One kernel table read, so it stays cheap at background priority. */
export function execNetstatTcp(timeoutMs = 4000): Promise<ExecResult> {
  return run(["/usr/sbin/netstat", "-anv", "-p", "tcp"], {}, timeoutMs);
}

/** Every listening TCP socket, in lsof field output. No DNS or port name lookups. */
export function execLsofListen(timeoutMs = 4000): Promise<ExecResult> {
  return run([LSOF_BIN, "-nP", "-w", "-iTCP", "-sTCP:LISTEN", "-F", "pctn"], {}, timeoutMs);
}

/** The working folder and name of each pid. Exits 1 when a pid is gone; the other pids still print. */
export function execLsofCwd(pids: readonly number[], timeoutMs = 4000): Promise<ExecResult> {
  return run([LSOF_BIN, "-a", "-nP", "-w", "-p", assertPids(pids), "-d", "cwd", "-F", "pcn"], {}, timeoutMs);
}

/** Elapsed time and full command line of some pids. */
export function execPsInfo(pids: readonly number[], timeoutMs = 3000): Promise<ExecResult> {
  return run(["/bin/ps", "-ww", "-o", "pid=,etime=,command=", "-p", assertPids(pids)], {}, timeoutMs);
}
