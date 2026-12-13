// bun run setup: the first-run setup. The flow is in scripts/setup-lib.ts.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { runSetup } from "./setup-lib.ts";

const ROOT = resolve(import.meta.dir, "..");
const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY;
const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;

const code = await runSetup(process.argv.slice(2), {
  home: homedir(),
  env: process.env,
  platform: process.platform,
  bunVersion: Bun.version,
  interactive,
  color: interactive && !process.env.NO_COLOR,
  which: (cmd) => {
    const found = Bun.which(cmd);
    if (found) return found;
    // A LaunchAgent or a bare shell may lack these folders on PATH.
    const dirs = ["/opt/homebrew/bin", "/usr/local/bin", resolve(homedir(), ".local", "bin"), resolve(homedir(), ".bun", "bin")];
    return dirs.map((d) => resolve(d, cmd)).find((p) => existsSync(p)) ?? null;
  },
  ask: async (q) => (rl ? await rl.question(q) : ""),
  print: (line) => console.log(line),
  install: async (env) => {
    const proc = Bun.spawn([resolve(ROOT, "scripts", "install-launchagent.sh")], { env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    return await proc.exited;
  },
  waitForServer: async (port) => {
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/info`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) return true;
      } catch {
        // not up yet
      }
      await Bun.sleep(250);
    }
    return false;
  },
  open: (url) => {
    if (process.platform === "darwin") Bun.spawn(["/usr/bin/open", url], { stdout: "ignore", stderr: "ignore" });
  },
  now: () => new Date(),
});
rl?.close();
process.exit(code);
