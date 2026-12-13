// Screen-text status classifier.
//
// Two layers. First, Claude Code's own screen markers: the spinner line, the
// footer, the input box and its dialogs, as Claude Code 2.1 draws them. Second,
// a small set of prompt rules for any program: text that only shows when a
// program stops and waits for a key or an answer. The rules are kept narrow
// on purpose, so that ordinary output (a log line that says "continuing", a
// commit message that says "confirm") does not count as a prompt.

export type Status = "working" | "waiting" | "idle" | "unknown";
export type PaneKind = "claude" | "shell" | "process";

export interface StatusResult {
  status: Status;
  kind: PaneKind;
  reason: string;
}

/** One rule per kind of prompt. The name shows as the reason on the tile. */
export const PROMPT_RULES: readonly { name: string; re: RegExp }[] = [
  // Claude Code: "Do you trust the files in this folder?" Other tools say
  // "workspace trust" or "trust this project".
  { name: "trust question", re: /\btrust\b[^\n]*\b(?:files|folder|workspace|directory|project)\b|\bworkspace trust\b/i },
  // A short answer hint after a question: (y/n), [Y/n], (yes/no), [yes/no].
  { name: "yes or no", re: /[([]\s*y(?:es)?\s*\/\s*n(?:o)?\s*[)\]]/i },
  // Claude Code: "Do you want to proceed?", "Do you want to make this edit to
  // x?", "Would you like to proceed?". Also one-word questions that end a line.
  {
    name: "question to go on",
    re: /\b(?:do|would) you (?:want|like) to\b|\b(?:proceed|continue|overwrite|replace|delete|remove)\s*\?/i,
  },
  // Permission words that ask for a choice.
  { name: "permission", re: /\ballow (?:this|once|always)\b|\bapprove (?:this|the)\b/i },
  { name: "key to continue", re: /\bpress (?:enter|return|any key)\b/i },
  // A numbered menu with a cursor on one line: "❯ 1. Yes", "> 2) Skip".
  { name: "menu", re: /^\s*[❯›>]\s*\d+[.)]\s/m },
  // Programs that say it in words.
  {
    name: "asks for input",
    re: /\bwaiting for (?:your )?(?:input|response|answer|approval|confirmation)\b|\brequires? your (?:input|approval|confirmation)\b/i,
  },
];

// Prompts draw at the bottom of the screen, so only the last lines count.
export const TAIL_LINES = 12;

const SHELLS = new Set(["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh", "login", "-zsh", "-bash"]);

// Claude Code sets its process title to its version (for example 2.1.339),
// so pane_current_command shows a version number instead of "claude".
const CLAUDE_COMMAND = /^(claude|\d+\.\d+\.\d+)$/i;

// Claude Code footer and input box. The footer line is below the box.
const CLAUDE_SCREEN = /⏵⏵|\? for shortcuts|shift\+tab to cycle|esc to interrupt/i;
const CLAUDE_WORKING = /esc to interrupt/i;
// Spinner line while a turn runs, for example "✽ Ruminating… (37s · ↓ 3.2k tokens)".
const CLAUDE_SPINNER = /^\s*[✻✽✶✳✢·*]\s+\S[^\n]*…\s*\(\d/m;
// Permission and choice dialogs. These replace the input box.
const CLAUDE_DIALOG = /esc to cancel|do you want to (proceed|make this edit|create|run|allow)|❯\s*1\.\s/i;
// The empty or drafted input box: a horizontal rule, a line that starts with the prompt glyph, a rule.
const CLAUDE_INPUT_BOX = /─{8,}\s*\n\s*❯[^\n]*\n\s*─{8,}/;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;:?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** Last n non-empty lines, ANSI removed. */
export function tailLines(screen: string, n = TAIL_LINES): string {
  const lines = stripAnsi(screen)
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim() !== "");
  return lines.slice(-n).join("\n");
}

/** The name of the first prompt rule that matches the bottom of the screen, or null. */
export function promptRule(screen: string): string | null {
  const tail = tailLines(screen || "");
  for (const r of PROMPT_RULES) if (r.re.test(tail)) return r.name;
  return null;
}

/** True when the bottom of the screen shows a prompt that waits for a person. */
export function needsAttention(screen: string): boolean {
  return promptRule(screen) !== null;
}

export function paneKind(command: string, screen: string): PaneKind {
  if (CLAUDE_COMMAND.test(command.trim())) return "claude";
  // The pane command can be the parent shell while Claude runs as its child,
  // so also trust the Claude footer on screen.
  if (CLAUDE_SCREEN.test(tailLines(screen, 6))) return "claude";
  if (SHELLS.has(command.trim())) return "shell";
  return "process";
}

/**
 * Status from the pane's current command and the screen text.
 * screen is undefined when no capture is available (for example the pane closed).
 */
export function classify(command: string, screen: string | undefined, dead = false): StatusResult {
  if (screen === undefined) {
    return { status: "unknown", kind: paneKind(command, ""), reason: "no capture" };
  }
  const kind = paneKind(command, screen);
  if (dead) return { status: "unknown", kind, reason: "pane is dead" };
  const tail = tailLines(screen);

  if (kind === "claude") {
    if (CLAUDE_DIALOG.test(tail) && !CLAUDE_INPUT_BOX.test(tail)) {
      return { status: "waiting", kind, reason: "claude dialog" };
    }
    if (CLAUDE_WORKING.test(tail) || CLAUDE_SPINNER.test(tail)) {
      return { status: "working", kind, reason: "claude spinner" };
    }
    if (CLAUDE_INPUT_BOX.test(tail)) {
      // The input box means Claude waits for a new message. Narration above it
      // can contain words like "confirm", so the generic prompt check does not
      // apply here.
      return { status: "idle", kind, reason: "claude input box" };
    }
    const rule = promptRule(screen);
    if (rule) return { status: "waiting", kind, reason: rule };
    return { status: "unknown", kind, reason: "no claude marker" };
  }

  const rule = promptRule(screen);
  if (rule) return { status: "waiting", kind, reason: rule };
  if (kind === "shell") return { status: "idle", kind, reason: "shell prompt" };
  // A long-running process such as a dev server: the screen alone cannot say.
  return { status: "unknown", kind, reason: `running ${command || "process"}` };
}
