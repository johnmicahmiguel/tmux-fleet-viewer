// Server-Sent Events hub. The collector runs on a timer only while at least
// one browser is connected. Each tick sends only the tiles that changed and
// the ids of tiles that left. With no browser connected, nothing runs.

import type { Collector, Snapshot, Tile } from "./collector.ts";

export interface FleetDiff {
  at: number;
  tmuxRunning: boolean;
  error: string | null;
  full: boolean; // true: upsert holds every tile, the client drops all others
  upsert: Tile[];
  remove: string[]; // tile keys
  sessionCount: number;
}

export const tileKey = (t: Pick<Tile, "sessionId" | "sessionCreated">) => `${t.sessionId}@${t.sessionCreated}`;

export function allTiles(s: Snapshot): Tile[] {
  return s.groups.flatMap((g) => g.tiles);
}

/** Diff of two snapshots, by tile key and tile content. */
export function diffSnapshots(prev: Map<string, string> | null, next: Snapshot): { diff: FleetDiff; index: Map<string, string> } {
  const index = new Map<string, string>();
  const upsert: Tile[] = [];
  for (const t of allTiles(next)) {
    const key = tileKey(t);
    const body = JSON.stringify(t);
    index.set(key, body);
    if (!prev || prev.get(key) !== body) upsert.push(t);
  }
  const remove = prev ? [...prev.keys()].filter((k) => !index.has(k)) : [];
  return {
    index,
    diff: {
      at: next.at,
      tmuxRunning: next.tmuxRunning,
      error: next.error,
      full: prev === null,
      upsert,
      remove,
      sessionCount: next.sessionCount,
    },
  };
}

interface Client {
  send: (chunk: string) => void;
  close: () => void;
}

export class Hub {
  private clients = new Set<Client>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private index: Map<string, string> | null = null;
  // The snapshot that this.index describes. A new client starts from it, so
  // the next diff applies cleanly to what that client holds.
  private lastSnap: Snapshot | null = null;
  private running = false;
  ticks = 0;

  constructor(
    private readonly collector: Pick<Collector, "snapshot">,
    private readonly tickMs = 2000,
  ) {}

  get clientCount(): number {
    return this.clients.size;
  }

  /** Returns an SSE response for one browser. */
  connect(signal: AbortSignal, extraHeaders: Record<string, string>): Response {
    const enc = new TextEncoder();
    let client: Client | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        client = {
          send: (chunk) => {
            try {
              controller.enqueue(enc.encode(chunk));
            } catch {
              this.drop(client!);
            }
          },
          close: () => {
            try {
              controller.close();
            } catch {
              // already closed
            }
          },
        };
        this.clients.add(client);
        client.send("retry: 3000\n\n");
        this.sendFullTo(client);
        this.ensureRunning();
      },
      cancel: () => {
        if (client) this.drop(client);
      },
    });
    signal.addEventListener("abort", () => {
      if (client) this.drop(client);
    });
    return new Response(stream, {
      status: 200,
      headers: {
        ...extraHeaders,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      },
    });
  }

  private drop(c: Client): void {
    if (!this.clients.delete(c)) return;
    c.close();
    if (this.clients.size === 0) this.stop();
  }

  private async sendFullTo(c: Client): Promise<void> {
    try {
      // With no hub snapshot yet, the first tick sends a full list to everyone anyway.
      const snap = this.lastSnap ?? (await this.collector.snapshot());
      const { diff } = diffSnapshots(null, snap);
      if (this.clients.has(c)) c.send(`event: fleet\ndata: ${JSON.stringify(diff)}\n\n`);
    } catch {
      // the next tick tries again
    }
  }

  private ensureRunning(): void {
    if (this.timer || this.running) return;
    this.schedule();
    if (!this.heartbeat) {
      // Comment lines keep idle proxies and the server from closing the stream.
      this.heartbeat = setInterval(() => this.broadcast(": ping\n\n"), 15000);
    }
  }

  private schedule(): void {
    this.timer = setTimeout(() => this.tick(), this.tickMs);
  }

  private async tick(): Promise<void> {
    this.timer = null;
    if (this.clients.size === 0) return;
    this.running = true;
    try {
      const snap = await this.collector.snapshot();
      const { diff, index } = diffSnapshots(this.index, snap);
      const first = this.index === null;
      this.index = index;
      this.lastSnap = snap;
      this.ticks++;
      if (first || diff.upsert.length || diff.remove.length) {
        // A full list goes to everyone on the first tick; later only changes.
        this.broadcast(`event: fleet\ndata: ${JSON.stringify({ ...diff, full: first })}\n\n`);
      } else {
        this.broadcast(`event: tick\ndata: ${JSON.stringify({ at: snap.at })}\n\n`);
      }
    } catch {
      // keep going; the page shows stale data after a few missed ticks
    } finally {
      this.running = false;
      if (this.clients.size > 0) this.schedule();
    }
  }

  private broadcast(chunk: string): void {
    for (const c of [...this.clients]) c.send(chunk);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.timer = null;
    this.heartbeat = null;
    this.index = null;
    this.lastSnap = null;
  }

  closeAll(): void {
    for (const c of [...this.clients]) this.drop(c);
    this.stop();
  }
}
