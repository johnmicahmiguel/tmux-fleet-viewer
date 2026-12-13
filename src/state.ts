// The viewer's own folder. It holds the hook status files, the optional
// allowed-hosts file and the remote access key. It is separate from every
// conductor and Claude file.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function stateDir(): string {
  const dir = process.env.FLEET_STATE_DIR || join(homedir(), ".local", "state", "tmux-fleet-viewer");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Exact hostname: letters, digits, dots and dashes, no port, no wildcard. */
const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Parses a list of hostnames (comma, space or new line). Comments start with #. Bad entries are dropped. */
export function parseAllowedHosts(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    for (const raw of line.replace(/#.*/, "").split(/[\s,]+/)) {
      const h = raw.trim().toLowerCase();
      if (h && HOST_RE.test(h) && !out.includes(h)) out.push(h);
    }
  }
  return out;
}

/**
 * Extra hostnames that may reach the server (for example a Cloudflare tunnel
 * host). Opt-in: from FLEET_VIEWER_ALLOWED_HOSTS and from the file
 * "allowed-hosts" in the state folder. Empty by default, so only loopback works.
 */
export function loadAllowedHosts(dir = stateDir()): string[] {
  let text = process.env.FLEET_VIEWER_ALLOWED_HOSTS ?? "";
  const file = join(dir, "allowed-hosts");
  if (existsSync(file)) text += "\n" + readFileSync(file, "utf8");
  return parseAllowedHosts(text);
}

const KEY_RE = /^[A-Za-z0-9_-]{32,128}$/;

/**
 * The remote access key, kept in "remote-key" in the state folder (mode 0600).
 * Made on the first start with remote access on. Delete the file and restart
 * to get a new key; that signs out every remote browser.
 */
export function loadOrCreateRemoteKey(dir = stateDir()): string {
  const file = join(dir, "remote-key");
  if (existsSync(file)) {
    const old = readFileSync(file, "utf8").trim();
    if (KEY_RE.test(old)) {
      chmodSync(file, 0o600);
      return old;
    }
  }
  const key = randomBytes(32).toString("base64url");
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return key;
}
