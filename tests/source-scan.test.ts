// Fails the build if a write path shows up in the app. The viewer is read-only:
// - no tmux write, attach or kill verb anywhere in shipped code, and the tmux
//   allowlist holds exactly list-panes, capture-pane and display-message;
// - tmux starts only through runTmux in src/tmux.ts, which checks every
//   command against the allowlist, so a verb built at run time is refused too;
// - the server answers GET and HEAD only, and the page sends no write request;
// - no git write subcommand anywhere in shipped code;
// - only src/exec.ts starts processes, and only it signals one (its own child on timeout).
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ALLOWED_SUBCOMMANDS, TmuxCommandRefused, assertAllowed } from "../src/tmux.ts";

const ROOT = join(import.meta.dir, "..");

function files(dir: string, exts = /\.(ts|js|mjs|html|md|css|sh)$/): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "vendor" || name === "node_modules") continue;
      out.push(...files(p, exts));
    } else if (exts.test(name)) out.push(p);
  }
  return out;
}

const shipped = [...files(join(ROOT, "src")), ...files(join(ROOT, "public")), ...files(join(ROOT, "hooks"))];
const rel = (f: string) => f.slice(ROOT.length + 1);
const read = (f: string) => readFileSync(f, "utf8");
const word = (w: string) => new RegExp(`(^|[^\\w-])${w.replace(/[-]/g, "\\-")}([^\\w-]|$)`);

const FORBIDDEN_TMUX = [
  "send-keys", "send-prefix", "kill-session", "kill-server", "kill-pane", "kill-window",
  "attach-session", "attach", "detach-client", "switch-client", "new-session", "new-window",
  "split-window", "respawn-pane", "respawn-window", "resize-pane", "resize-window",
  "pipe-pane", "set-option", "set-window-option", "set-environment", "set-buffer",
  "paste-buffer", "load-buffer", "save-buffer", "delete-buffer", "rename-session",
  "rename-window", "select-pane", "select-window", "refresh-client", "source-file",
  "run-shell", "if-shell", "bind-key", "unbind-key", "swap-pane", "move-window", "link-window",
  "clear-history", "copy-mode", "lock-server", "wait-for", "-CC", "control-mode",
  "set-hook", "display-popup", "display-menu", "command-prompt", "confirm-before", "break-pane",
  "join-pane", "rotate-window", "swap-window", "unlink-window", "lock-session", "lock-client",
  "suspend-client", "server-access", "choose-tree",
];

// git subcommands that write, fetch or change the working tree.
const FORBIDDEN_GIT = [
  "fetch", "pull", "push", "merge", "reset", "checkout", "switch", "restore", "commit", "rebase",
  "cherry-pick", "revert", "stash", "clean", "rm", "mv", "add", "tag", "gc", "prune", "update-ref",
  "worktree", "remote", "submodule", "config", "init", "clone", "am", "apply", "notes", "replace",
];

describe("source scan", () => {
  test("found the shipped files", () => {
    expect(shipped.length).toBeGreaterThanOrEqual(10);
  });
  for (const file of shipped) {
    const text = read(file);
    test(`${rel(file)}: no tmux write or attach verb`, () => {
      expect(FORBIDDEN_TMUX.filter((w) => word(w).test(text))).toEqual([]);
    });
    // src/ports.ts names the wildcard address only as a label for lsof's "*".
    test(`${rel(file)}: no wildcard bind`, () => {
      if (rel(file) === "src/ports.ts") expect(text).not.toMatch(/Bun\.serve|hostname\s*:/);
      else expect(text).not.toContain("0.0.0.0");
    });
  }

  test("the tmux allowlist refuses every write verb, even one built at run time", () => {
    expect([...ALLOWED_SUBCOMMANDS]).toEqual(["list-panes", "capture-pane", "display-message"]);
    for (const verb of FORBIDDEN_TMUX) expect(() => assertAllowed([verb])).toThrow(TmuxCommandRefused);
    expect(() => assertAllowed(["list-panes", ";", "kill-server"])).toThrow(TmuxCommandRefused);
  });
  test("tmux starts only through runTmux, which checks the allowlist", () => {
    const hits = shipped.filter((f) => read(f).includes("execTmux")).map(rel).sort();
    expect(hits).toEqual(["src/exec.ts", "src/tmux.ts"]);
    const src = read(join(ROOT, "src", "tmux.ts"));
    expect(src.split("execTmux(").length - 1).toBe(1);
    const fn = src.slice(src.indexOf("export const runTmux"));
    const body = fn.slice(0, fn.indexOf("};"));
    expect(body.indexOf("buildBatchArgv(")).toBeGreaterThan(0);
    expect(body.indexOf("buildBatchArgv(")).toBeLessThan(body.indexOf("execTmux("));
  });
  test("the server answers GET and HEAD only", () => {
    const src = read(join(ROOT, "src", "server.ts"));
    expect(src).toContain('if (method !== "GET" && method !== "HEAD") return respond("method not allowed');
    expect(/["'](POST|PUT|PATCH|DELETE)["']/.test(src)).toBe(false);
  });
  test("only src/exec.ts signals a process", () => {
    for (const file of shipped) {
      if (file.endsWith(join("src", "exec.ts"))) continue;
      const text = read(file).replace(/^\s*\/\/.*$/gm, "");
      expect({ file: rel(file), kills: /process\.kill\s*\(|\.kill\s*\(/.test(text) }).toEqual({ file: rel(file), kills: false });
    }
  });
  test("the read-only tmux allowlist names exactly three subcommands", () => {
    expect(read(join(ROOT, "src", "tmux.ts"))).toContain('["list-panes", "capture-pane", "display-message"]');
  });
  test("the git allowlist holds only read-only subcommands", () => {
    const src = read(join(ROOT, "src", "exec.ts"));
    const block = src.slice(src.indexOf("GIT_ALLOWED"), src.indexOf("};", src.indexOf("GIT_ALLOWED")));
    const keys = [...block.matchAll(/^\s+"([a-z-]+)":/gm)].map((m) => m[1]).sort();
    expect(keys).toEqual(["merge-base", "rev-parse", "symbolic-ref"]);
  });
  test("no git write subcommand in shipped code", () => {
    for (const f of shipped.filter((x) => /\.(ts|js|sh)$/.test(x))) {
      const text = read(f);
      // Look at string literals that are git arguments: "<sub>" next to git usage.
      for (const g of FORBIDDEN_GIT) {
        expect({ file: rel(f), g, hit: new RegExp(`["'\`]${g}["'\`]`).test(text) && /git/i.test(text) }).toEqual({ file: rel(f), g, hit: false });
      }
    }
  });
  test("only src/exec.ts starts processes", () => {
    for (const file of shipped) {
      if (file.endsWith(join("src", "exec.ts"))) continue;
      const text = read(file);
      expect({ file: rel(file), spawns: /Bun\.spawn|child_process|\bexecSync\b|\bspawnSync\b|Bun\.\$/.test(text) }).toEqual({ file: rel(file), spawns: false });
    }
  });
  test("the page sends no write request", () => {
    for (const f of shipped.filter((x) => x.includes(join("public", "")))) {
      const js = read(f);
      expect({ f: rel(f), write: /method\s*:\s*["'](POST|PUT|PATCH|DELETE)/i.test(js) }).toEqual({ f: rel(f), write: false });
    }
  });
  test("the usage panel only reads: no file writes, moves or deletes in its files", () => {
    for (const f of ["src/usage.ts", "src/pricing.ts", "src/ports.ts"]) {
      const text = read(join(ROOT, f));
      const writes = /\b(writeFile|writeFileSync|appendFile|appendFileSync|mkdir|mkdirSync|rename|renameSync|unlink|unlinkSync|rm|rmSync|rmdir|copyFile|copyFileSync|truncate|truncateSync|chmod|chmodSync|utimes|createWriteStream|openSync|Bun\.write)\s*\(/;
      expect({ f, write: writes.test(text) }).toEqual({ f, write: false });
    }
  });
  test("no login reads and no network calls: the server talks only to its own clients", () => {
    const login = /Claude Code-credentials|\.credentials\.json|find-generic-password|claudeAiOauth|accessToken|api\.anthropic\.com|keychain|\/usr\/bin\/security/i;
    expect(shipped.filter((f) => login.test(read(f))).map(rel)).toEqual([]);
    // Bearer and Authorization show up only in src/server.ts, which reads the
    // viewer's own remote access key from incoming requests.
    expect(shipped.filter((f) => /\bBearer\b|Authorization/i.test(read(f))).map(rel)).toEqual(["src/server.ts"]);
    const net = /\bfetch\s*\(|fetchFn\s*\(|https?:\/\/(?!127\.0\.0\.1|localhost)[a-z0-9.-]+\.[a-z]{2,}/i;
    // The SVG namespace in src/icon.ts is a name, not a request.
    const code = (f: string) => read(f).replace(/^\s*\/\/.*$/gm, "").replaceAll('xmlns="http://www.w3.org/2000/svg"', "");
    expect(shipped.filter((f) => f.includes(`${join("src", "")}`) && net.test(code(f))).map(rel)).toEqual([]);
  });
  test("the ports scan never signals a process or opens a socket", () => {
    const text = read(join(ROOT, "src", "ports.ts")).replace(/^\s*\/\/.*$/gm, "");
    expect(/process\.kill|\.kill\(|Bun\.connect|Bun\.listen|node:net|node:http|\bfetch\s*\(/.test(text)).toBe(false);
    // lsof and ps run only in their fixed read-only forms.
    const exec = read(join(ROOT, "src", "exec.ts"));
    expect(exec).toContain('[LSOF_BIN, "-nP", "-w", "-iTCP", "-sTCP:LISTEN", "-F", "pctn"]');
    expect(exec).toContain('[LSOF_BIN, "-a", "-nP", "-w", "-p", assertPids(pids), "-d", "cwd", "-F", "pcn"]');
    expect(exec).toContain('["/usr/sbin/netstat", "-anv", "-p", "tcp"]');
    expect(exec).toContain('["/bin/ps", "-ww", "-o", "pid=,etime=,command=", "-p", assertPids(pids)]');
  });
  test("the page only fetches its own server", () => {
    const js = read(join(ROOT, "public", "app.js"));
    const targets = [...js.matchAll(/fetch\(\s*([`"'])([^`"']*)/g)].map((m) => m[2]);
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) expect(t.startsWith("/")).toBe(true);
  });
  test("no em dashes in the repo text", () => {
    const all = [
      ...shipped,
      ...files(join(ROOT, "tests")),
      ...files(join(ROOT, "docs")),
      ...files(join(ROOT, "scripts"), /./),
      ...files(join(ROOT, "menubar"), /\.(swift|plist)$/),
      ...files(join(ROOT, "fixtures"), /./),
      ...["README.md", "SECURITY.md", "CONTRIBUTING.md", "LICENSE", "package.json", ".gitignore"].map((f) => join(ROOT, f)),
    ];
    for (const f of all) expect({ f: rel(f), dash: read(f).includes(String.fromCharCode(0x2014)) }).toEqual({ f: rel(f), dash: false });
  });
});

describe("page wiring", () => {
  // Catches a page script that still points at markup that was removed.
  test("every element id that app.js looks up exists in index.html", () => {
    const js = read(join(ROOT, "public", "app.js"));
    const html = read(join(ROOT, "public", "index.html"));
    const ids = [...js.matchAll(/getElementById\(\s*["']([\w-]+)["']\s*\)/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(5);
    // Ids that the page makes itself: direct ".id =" and the expand-all buttons.
    const created = new Set([
      ...[...js.matchAll(/\.id\s*=\s*["']([\w-]+)["']/g)].map((m) => m[1]),
      ...[...js.matchAll(/toggleAllButton\(\s*["']([\w-]+)["']/g)].map((m) => m[1]),
    ]);
    const missing = [...new Set(ids)].filter((id) => !created.has(id) && !html.includes(`id="${id}"`));
    expect(missing).toEqual([]);
  });
  test("app.js names no top-level const that it never declares", () => {
    const js = read(join(ROOT, "public", "app.js"));
    for (const name of ["confirmDialog", "resultsEl", "pendingKill", "csrf", "killEntries"]) expect({ name, used: new RegExp(`\\b${name}\\b`).test(js) }).toEqual({ name, used: false });
  });
});
