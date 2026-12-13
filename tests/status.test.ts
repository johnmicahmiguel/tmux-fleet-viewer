import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, needsAttention, paneKind, promptRule, stripAnsi, tailLines } from "../src/status.ts";

const screen = (name: string) => readFileSync(join(import.meta.dir, "..", "fixtures", "screens", name), "utf8");

describe("prompt rules", () => {
  const yes = [
    "Do you trust the files in this folder?",
    "Workspace trust required",
    "Continue? (y/n)",
    "Overwrite [Y/n]",
    "Delete it? (yes/no)",
    "Do you want to proceed",
    "Allow this action",
    "Press Enter to continue",
    "press any key",
    "  ❯ 1. Yes",
    "  > 2) Skip",
    "Waiting for your input",
    "This requires your approval",
    // Claude Code's own wording.
    " Do you want to make this edit to server.ts?",
    " Would you like to proceed?",
    " Do you trust the files in this folder?",
  ];
  for (const s of yes) test(`flags: ${s}`, () => expect(needsAttention(`some output\n${s}`)).toBe(true));

  const no = [
    "Continuing with the refactor...",
    "Compiled successfully",
    "GET / 200 in 34ms",
    "All 12 tests passed",
    "Please confirm the build output looks right in the PR description.",
    "Approved by the reviewer",
    "",
  ];
  for (const s of no) test(`ignores: ${JSON.stringify(s)}`, () => expect(needsAttention(s)).toBe(false));

  test("only the last 12 non-empty lines count", () => {
    const old = "Continue? (y/n)\n" + Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
    expect(needsAttention(old)).toBe(false);
    expect(needsAttention(old + "\nContinue? (y/n)")).toBe(true);
  });

  test("each rule has a name that shows as the reason", () => {
    expect(promptRule("Overwrite [Y/n]")).toBe("yes or no");
    expect(promptRule("  ❯ 1. Yes")).toBe("menu");
    expect(promptRule("Do you trust the files in this folder?")).toBe("trust question");
    expect(promptRule("all good")).toBeNull();
  });

  test("ANSI codes do not hide a prompt", () => {
    expect(needsAttention("\u001b[1mContinue?\u001b[0m \u001b[33m(y/n)\u001b[0m")).toBe(true);
  });
});

describe("stripAnsi and tailLines", () => {
  test("removes SGR and OSC", () => {
    expect(stripAnsi("\u001b[38;2;1;2;3mhi\u001b[0m\u001b]8;;http://x\u0007link\u001b]8;;\u0007")).toBe("hilink");
  });
  test("drops blank lines and keeps the tail", () => {
    expect(tailLines("a\n\n  \nb\nc\n", 2)).toBe("b\nc");
  });
});

describe("paneKind", () => {
  test("Claude Code shows its version as the command", () => expect(paneKind("2.1.339", "")).toBe("claude"));
  test("claude command", () => expect(paneKind("claude", "")).toBe("claude"));
  test("shell running Claude as a child is seen by its footer", () => {
    expect(paneKind("zsh", screen("claude-idle.txt"))).toBe("claude");
  });
  test("plain shell", () => expect(paneKind("zsh", screen("shell-prompt.txt"))).toBe("shell"));
  test("other process", () => expect(paneKind("node", screen("devserver.txt"))).toBe("process"));
});

describe("classify", () => {
  test("Claude working", () => {
    expect(classify("2.1.339", screen("claude-working.txt"))).toMatchObject({ status: "working", kind: "claude" });
  });
  test("Claude idle input box, even when narration says confirm", () => {
    expect(classify("2.1.339", screen("claude-idle.txt"))).toMatchObject({ status: "idle", kind: "claude" });
  });
  test("Claude permission dialog is waiting", () => {
    expect(classify("2.1.339", screen("claude-permission.txt"))).toMatchObject({ status: "waiting" });
  });
  test("Claude trust gate is waiting", () => {
    expect(classify("claude", screen("claude-trust.txt"))).toMatchObject({ status: "waiting" });
  });
  test("Claude with no marker is unknown, not idle", () => {
    expect(classify("2.1.339", "loading...")).toMatchObject({ status: "unknown" });
  });
  test("shell y/n prompt is waiting", () => {
    expect(classify("bash", screen("shell-yn.txt"))).toMatchObject({ status: "waiting", kind: "shell" });
  });
  test("shell prompt is idle", () => {
    expect(classify("zsh", screen("shell-prompt.txt"))).toMatchObject({ status: "idle", kind: "shell" });
  });
  test("dev server is unknown, never idle", () => {
    expect(classify("node", screen("devserver.txt"))).toMatchObject({ status: "unknown", kind: "process" });
  });
  test("missing capture is unknown", () => {
    expect(classify("zsh", undefined)).toMatchObject({ status: "unknown", reason: "no capture" });
  });
  test("dead pane is unknown", () => {
    expect(classify("zsh", "x", true)).toMatchObject({ status: "unknown" });
  });
});
