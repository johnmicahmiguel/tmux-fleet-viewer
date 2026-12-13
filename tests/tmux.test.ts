import { describe, expect, test } from "bun:test";
import {
  FIELD_SEP,
  TmuxCommandRefused,
  assertAllowed,
  buildBatchArgv,
  captureBatchCommands,
  isNoServer,
  listPanesCommand,
  parseListPanes,
  splitCaptureOutput,
} from "../src/tmux.ts";

describe("allowlist", () => {
  test("allows the read-only commands", () => {
    expect(() => assertAllowed(listPanesCommand())).not.toThrow();
    expect(() => assertAllowed(["capture-pane", "-p", "-t", "%1"])).not.toThrow();
    expect(() => assertAllowed(["display-message", "-p", "x"])).not.toThrow();
  });
  const refused = [
    ["send-keys", "-t", "%1", "y"],
    ["kill-session", "-t", "x"],
    ["kill-server"],
    ["attach-session", "-r"],
    ["attach"],
    ["resize-window", "-x", "10"],
    ["pipe-pane", "cat"],
    ["set-option", "-g", "x"],
    ["new-session"],
    ["refresh-client"],
    ["capture-pane", "-t", "%1"], // without -p it would fill a paste buffer
    ["display-message", "hello"], // without -p it shows on a client
    ["list-panes", ";", "kill-server"],
    [],
  ];
  for (const cmd of refused) {
    test(`refuses ${JSON.stringify(cmd)}`, () => expect(() => assertAllowed(cmd)).toThrow(TmuxCommandRefused));
  }
  test("batch checks every command", () => {
    expect(() => buildBatchArgv([listPanesCommand(), ["send-keys", "x"]])).toThrow(TmuxCommandRefused);
  });
  test("batch joins with ;", () => {
    expect(buildBatchArgv([["display-message", "-p", "a"], ["display-message", "-p", "b"]])).toEqual([
      "display-message", "-p", "a", ";", "display-message", "-p", "b",
    ]);
  });
  test("capture batch rejects a bad pane id", () => {
    expect(() => captureBatchCommands(["%1", "x; kill"])).toThrow(TmuxCommandRefused);
  });
});

describe("parseListPanes", () => {
  const line = (...f: string[]) => f.join(FIELD_SEP);
  test("parses fields", () => {
    const out = parseListPanes(
      [
        line("acme-cf-flags", "$0", "0", "0", "%0", "92184", "zsh", "1796699948", "80", "24", "0", "0", "0", "0", "1700000000", "555"),
        line("a b|c", "$3", "1", "2", "%7", "1", "2.1.339", "1796700363", "200", "60", "1", "0", "1", "1", "1700000001", "555", "/Users/x/repo"),
        "garbage",
        line("x", "$1", "0", "0", "not-a-pane", "1", "zsh", "1", "1", "1", "0", "0", "0", "0", "1700000000", "555"),
        "",
      ].join("\n"),
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ sessionName: "acme-cf-flags", sessionId: "$0", paneId: "%0", command: "zsh", activity: 1796699948, width: 80, alternate: false, attached: false, cwd: null });
    expect(out[1]).toMatchObject({ sessionName: "a b|c", windowIndex: 1, paneIndex: 2, alternate: true, inMode: true, attached: true, cwd: "/Users/x/repo" });
  });
  test("no server is an empty fleet", () => {
    expect(isNoServer("no server running on /private/tmp/tmux-501/default")).toBe(true);
    expect(isNoServer("error connecting to /tmp/tmux-501/default (No such file or directory)")).toBe(true);
    expect(isNoServer("can't find pane: %9")).toBe(false);
  });
});

describe("splitCaptureOutput", () => {
  test("splits by marker", () => {
    const M = "\u001eFLEETVIEW-PANE ";
    const out = splitCaptureOutput(`${M}%1\nline a\nline b\n${M}%22\n\n${M}%3\nlast\n`);
    expect(out.get("%1")).toBe("line a\nline b");
    expect(out.get("%22")).toBe("");
    expect(out.get("%3")).toBe("last");
  });
  test("partial batch keeps what arrived", () => {
    const M = "\u001eFLEETVIEW-PANE ";
    const out = splitCaptureOutput(`${M}%1\nok\n`);
    expect([...out.keys()]).toEqual(["%1"]);
  });
});
