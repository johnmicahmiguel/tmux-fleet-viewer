// tmux wrapper.
//
// Batches pass an allowlist of three read-only subcommands: list-panes,
// capture-pane (always with -p, so tmux never creates a paste buffer) and
// display-message (always with -p, so it prints to stdout and shows nothing
// on a client). Every other subcommand throws before any process starts.
//
// There is no write command. The viewer never changes tmux: it never closes
// or makes a session, never types into a pane and never changes an option. tests/source-scan.test.ts fails
// the build if a tmux write verb shows up anywhere in shipped code, or if
// tmux is started by any path other than runTmux below.

import { existsSync } from "node:fs";
import { execTmux } from "./exec.ts";

export const ALLOWED_SUBCOMMANDS = ["list-panes", "capture-pane", "display-message"] as const;
type Allowed = (typeof ALLOWED_SUBCOMMANDS)[number];

const NEEDS_PRINT_FLAG: ReadonlySet<string> = new Set(["capture-pane", "display-message"]);

// launchd and some shells give a bare PATH, so call tmux by full path.
const TMUX_CANDIDATES = ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"];

export function resolveTmuxBin(): string {
  const fromEnv = process.env.FLEET_TMUX_BIN;
  if (fromEnv) return fromEnv;
  for (const p of TMUX_CANDIDATES) if (existsSync(p)) return p;
  return "tmux";
}

export class TmuxCommandRefused extends Error {}

/**
 * Optional tmux socket name (tmux -L). Tests and the CPU check use a separate
 * socket so they never see or touch the live sessions on the default server.
 */
export function socketArgs(): string[] {
  const name = process.env.FLEET_TMUX_SOCKET;
  if (!name) return [];
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new TmuxCommandRefused("bad socket name");
  return ["-L", name];
}

/** Throws if one command (argv without the tmux binary) is not on the allowlist. */
export function assertAllowed(cmd: readonly string[]): void {
  if (cmd.length === 0) throw new TmuxCommandRefused("empty tmux command");
  const sub = cmd[0];
  if (!(ALLOWED_SUBCOMMANDS as readonly string[]).includes(sub)) {
    throw new TmuxCommandRefused(`tmux subcommand not allowed: ${sub}`);
  }
  if (NEEDS_PRINT_FLAG.has(sub) && !cmd.includes("-p")) {
    throw new TmuxCommandRefused(`${sub} must use -p`);
  }
  for (const arg of cmd) {
    // A ";" argument would chain a second, unchecked command into the batch.
    if (arg === ";" || arg === "\\;") throw new TmuxCommandRefused("command separator inside a command");
  }
}

/** Builds one argv that runs every command in a single tmux client process. */
export function buildBatchArgv(cmds: readonly (readonly string[])[]): string[] {
  const argv: string[] = [];
  cmds.forEach((cmd, i) => {
    assertAllowed(cmd);
    if (i > 0) argv.push(";");
    argv.push(...cmd);
  });
  return argv;
}

export interface TmuxResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

export type TmuxRunner = (cmds: readonly (readonly string[])[]) => Promise<TmuxResult>;

/** Runs a batch of allowlisted commands as one tmux process. */
export const runTmux: TmuxRunner = async (cmds) => {
  const argv = buildBatchArgv(cmds);
  const r = await execTmux(resolveTmuxBin(), [...socketArgs(), ...argv]);
  return { ok: r.ok, code: r.code, stdout: r.stdout, stderr: r.stderr };
};

// ---------------------------------------------------------------------------
// Pane list

// Fields are joined by a unit separator, which never shows up in session names.
export const FIELD_SEP = "\u001f";
const PANE_FIELDS = [
  "session_name",
  "session_id",
  "window_index",
  "pane_index",
  "pane_id",
  "pane_pid",
  "pane_current_command",
  "window_activity",
  "pane_width",
  "pane_height",
  "alternate_on",
  "pane_dead",
  "pane_in_mode",
  "session_attached",
  "session_created",
  "pid",
  "pane_current_path",
] as const;
// Fields before pane_current_path are required. The path is optional, so a
// line from an older format still parses.
const REQUIRED_FIELDS = PANE_FIELDS.length - 1;

export const LIST_PANES_FORMAT = PANE_FIELDS.map((f) => `#{${f}}`).join(FIELD_SEP);

export interface PaneInfo {
  sessionName: string;
  sessionId: string;
  windowIndex: number;
  paneIndex: number;
  paneId: string;
  panePid: number;
  command: string;
  activity: number; // unix seconds, per window
  width: number;
  height: number;
  alternate: boolean;
  dead: boolean;
  inMode: boolean;
  attached: boolean;
  sessionCreated: number; // unix seconds; with sessionId it names one session for its whole life
  serverPid: number; // tmux server pid, to tell hook files from an older tmux server apart
  cwd: string | null; // pane_current_path, to find the pane's Claude transcripts
}

export function listPanesCommand(): string[] {
  return ["list-panes", "-a", "-F", LIST_PANES_FORMAT];
}

export function parseListPanes(stdout: string): PaneInfo[] {
  const out: PaneInfo[] = [];
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const f = line.split(FIELD_SEP);
    if (f.length < REQUIRED_FIELDS) continue;
    const [sessionName, sessionId, wi, pi, paneId, pid, command, act, w, h, alt, dead, mode, att, created, spid, cwd] = f;
    if (!/^%\d+$/.test(paneId)) continue;
    out.push({
      sessionName,
      sessionId,
      windowIndex: Number(wi) || 0,
      paneIndex: Number(pi) || 0,
      paneId,
      panePid: Number(pid) || 0,
      command,
      activity: Number(act) || 0,
      width: Number(w) || 0,
      height: Number(h) || 0,
      alternate: alt === "1",
      dead: dead === "1",
      inMode: mode === "1",
      attached: att !== "" && att !== "0",
      sessionCreated: Number(created) || 0,
      serverPid: Number(spid) || 0,
      cwd: cwd ? cwd : null,
    });
  }
  return out;
}

/** True when tmux says no server runs, which is an empty fleet, not an error. */
export function isNoServer(stderr: string): boolean {
  return /no server running|error connecting to|no sessions/i.test(stderr);
}

// ---------------------------------------------------------------------------
// Batched capture

const MARK_PREFIX = "\u001eFLEETVIEW-PANE ";

/**
 * Commands that capture several panes in one tmux process. A marker line from
 * display-message -p goes before each capture so the output can be split.
 * startLine: undefined for the visible screen, or a negative number for history.
 */
export function captureBatchCommands(paneIds: readonly string[], startLine?: number): string[][] {
  const cmds: string[][] = [];
  for (const id of paneIds) {
    if (!/^%\d+$/.test(id)) throw new TmuxCommandRefused(`bad pane id: ${id}`);
    cmds.push(["display-message", "-p", "-t", id, `${MARK_PREFIX}#{pane_id}`]);
    const cap = ["capture-pane", "-p", "-e", "-J", "-t", id];
    if (startLine !== undefined) cap.push("-S", String(startLine));
    cmds.push(cap);
  }
  return cmds;
}

/** Splits batched capture output back into one text per pane id. */
export function splitCaptureOutput(stdout: string): Map<string, string> {
  const result = new Map<string, string>();
  const parts = stdout.split(MARK_PREFIX);
  for (const part of parts.slice(1)) {
    const nl = part.indexOf("\n");
    const id = (nl === -1 ? part : part.slice(0, nl)).trim();
    if (!/^%\d+$/.test(id)) continue;
    let body = nl === -1 ? "" : part.slice(nl + 1);
    if (body.endsWith("\n")) body = body.slice(0, -1);
    result.set(id, body);
  }
  return result;
}
