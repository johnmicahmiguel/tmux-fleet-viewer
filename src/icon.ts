// App icon for the PWA and the menu bar app: the "Radar" logo. One list of
// shapes gives both the SVG and the PNGs, so no image files sit in git. The
// PNG renderer is plain TypeScript (signed distance shapes plus node:zlib),
// with no tools to install.
//
// The picture: a deep blue tile with radar rings, a bright sweep, and each
// agent as a blip (green, blue, and amber with a halo when it needs you).

import { deflateSync } from "node:zlib";

/**
 * "any": macOS icon grid (824 of 1024, rounded, soft shadow), for the PWA and the .icns.
 * "maskable": full bleed square, art inside the safe zone, for maskable icons and apple-touch-icon.
 * "favicon": rounded tile edge to edge with bolder lines, for the browser tab.
 */
export type IconKind = "any" | "maskable" | "favicon";

/** Bump this when the art changes: icon URLs carry ?v=<this> so installed copies fetch the new files. */
export const ICON_VERSION = 2;

type Rgb = [number, number, number];
type Stop = [offset: number, color: Rgb, alpha: number];
type Paint =
  | { t: "solid"; c: Rgb; a: number }
  | { t: "linear"; x1: number; y1: number; x2: number; y2: number; stops: Stop[] }
  | { t: "radial"; cx: number; cy: number; r: number; stops: Stop[] };
type Geo =
  | { t: "rect"; x: number; y: number; w: number; h: number; r: number }
  | { t: "rectStroke"; x: number; y: number; w: number; h: number; r: number; sw: number }
  | { t: "circle"; cx: number; cy: number; r: number }
  | { t: "ring"; cx: number; cy: number; r: number; sw: number }
  | { t: "line"; x1: number; y1: number; x2: number; y2: number; sw: number }
  // A pie slice from angle a0 to a1 (degrees, clockwise on screen, span under 180).
  | { t: "sector"; cx: number; cy: number; r: number; a0: number; a1: number };
interface Shape {
  g: Geo;
  p: Paint;
  /** A blurred copy moved down by dy (the tile shadow). */
  shadow?: { dy: number; sigma: number };
  /** Left out of PNGs smaller than this (too fine to see). */
  minSize?: number;
}

const hex = (s: string): Rgb => [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
const C = {
  top: hex("#0e2a44"),
  bottom: hex("#06121f"),
  teal: hex("#14b8a6"),
  cyan: hex("#67e8f9"),
  beam: hex("#cffafe"),
  center: hex("#ecfeff"),
  idle: hex("#34d399"),
  working: hex("#60a5fa"),
  waiting: hex("#fbbf24"),
};
const solid = (c: Rgb, a = 1): Paint => ({ t: "solid", c, a });

function polar(scale: number, r: number, deg: number): [number, number] {
  const a = (deg * Math.PI) / 180;
  return [512 + r * scale * Math.cos(a), 512 + r * scale * Math.sin(a)];
}

/** The radar on a 1024 canvas, centered, scaled around the center. bold: thicker lines for tiny sizes. */
function radar(scale: number, bold: boolean): Shape[] {
  const s = (v: number) => v * scale;
  const out: Shape[] = [];
  out.push({ g: { t: "circle", cx: 512, cy: 512, r: s(360) }, p: { t: "radial", cx: 512, cy: 512, r: s(360), stops: [[0, C.teal, 0.3], [1, C.teal, 0]] } });
  const rings: [number, number, number][] = [[300, 14, 0.42], [200, 12, 0.32], [100, 10, 0.26]];
  for (const [r, sw, a] of rings) {
    // In the bold (favicon) art the inner ring is left out of tiny PNGs, where it only adds noise.
    const minSize = bold && r === 100 ? 48 : undefined;
    out.push({ g: { t: "ring", cx: 512, cy: 512, r: s(r), sw: s(bold ? sw * 2.2 : sw) }, p: solid(C.cyan, bold ? Math.min(0.8, a * 1.6) : a), minSize });
  }
  if (!bold) {
    out.push({ g: { t: "line", x1: 512 - s(300), y1: 512, x2: 512 + s(300), y2: 512, sw: s(6) }, p: solid(C.cyan, 0.1), minSize: 64 });
    out.push({ g: { t: "line", x1: 512, y1: 512 - s(300), x2: 512, y2: 512 + s(300), sw: s(6) }, p: solid(C.cyan, 0.1), minSize: 64 });
  }
  const [x0, y0] = polar(scale, 300, -95);
  const [x1, y1] = polar(scale, 300, -30);
  out.push({ g: { t: "sector", cx: 512, cy: 512, r: s(300), a0: -95, a1: -30 }, p: { t: "linear", x1: x0, y1: y0, x2: x1, y2: y1, stops: [[0, C.cyan, 0], [1, C.cyan, 0.75]] } });
  out.push({ g: { t: "line", x1: 512, y1: 512, x2: x1, y2: y1, sw: s(bold ? 26 : 16) }, p: solid(C.beam) });
  const blips: [number, number, Rgb, boolean][] = [[230, -55, C.idle, false], [150, 150, C.working, false], [250, 60, C.waiting, true]];
  for (const [r, deg, color, halo] of blips) {
    const [cx, cy] = polar(scale, r, deg);
    if (halo) out.push({ g: { t: "circle", cx, cy, r: s(52) }, p: solid(color, 0.22) });
    out.push({ g: { t: "circle", cx, cy, r: s(bold ? 44 : 30) }, p: solid(color) });
    if (!bold) out.push({ g: { t: "ring", cx, cy, r: s(30), sw: s(4) }, p: solid(WHITE, 0.35), minSize: 64 });
  }
  out.push({ g: { t: "circle", cx: 512, cy: 512, r: s(bold ? 26 : 20) }, p: solid(C.center) });
  return out;
}

function shapes(kind: IconKind): Shape[] {
  // Plate size and corner radius per kind. "maskable" art stays inside the
  // center circle of 80% (radius 409): the outer ring ends at 368 at 1.2.
  const plate = kind === "any" ? { x: 100, s: 824, r: 186 } : kind === "favicon" ? { x: 0, s: 1024, r: 230 } : { x: 0, s: 1024, r: 0 };
  const g: Geo = { t: "rect", x: plate.x, y: plate.x, w: plate.s, h: plate.s, r: plate.r };
  const out: Shape[] = [];
  if (kind === "any") out.push({ g, p: solid(BLACK, 0.32), shadow: { dy: 14, sigma: 16 } });
  out.push({ g, p: { t: "linear", x1: 0, y1: plate.x, x2: 0, y2: plate.x + plate.s, stops: [[0, C.top, 1], [1, C.bottom, 1]] } });
  out.push({ g, p: { t: "radial", cx: 512, cy: plate.x, r: plate.s * 0.9, stops: [[0, WHITE, 0.16], [0.6, WHITE, 0]] } });
  out.push(...radar(kind === "any" ? 1 : kind === "favicon" ? 1.22 : 1.2, kind === "favicon"));
  if (kind !== "maskable") {
    // Soft inner highlight along the top edge of the tile.
    const sw = kind === "favicon" ? 10 : 6;
    const i = sw / 2;
    out.push({
      g: { t: "rectStroke", x: plate.x + i, y: plate.x + i, w: plate.s - sw, h: plate.s - sw, r: plate.r - i, sw },
      p: { t: "linear", x1: 0, y1: plate.x, x2: 0, y2: plate.x + plate.s, stops: [[0, WHITE, 0.38], [0.35, WHITE, 0.06], [1, WHITE, 0.02]] },
      minSize: 48,
    });
  }
  return out;
}

// ---------- SVG ----------

const rgb = (c: Rgb) => `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const n = (v: number) => String(Math.round(v * 100) / 100);

export function iconSvg(kind: IconKind = "any"): string {
  const defs: string[] = [];
  const body: string[] = [];
  // The favicon SVG is drawn tiny in browser tabs, so it leaves out the fine details too.
  const list = shapes(kind).filter((s) => !(kind === "favicon" && s.minSize));
  list.forEach((sh, i) => {
    let paint: string;
    let opacity = "";
    const p = sh.p;
    if (p.t === "solid") {
      paint = rgb(p.c);
      opacity = p.a < 1 ? n(p.a) : "";
    } else {
      const stops = p.stops.map(([o, c, a]) => `<stop offset="${n(o)}" stop-color="${rgb(c)}" stop-opacity="${n(a)}"/>`).join("");
      defs.push(
        p.t === "linear"
          ? `<linearGradient id="g${i}" gradientUnits="userSpaceOnUse" x1="${n(p.x1)}" y1="${n(p.y1)}" x2="${n(p.x2)}" y2="${n(p.y2)}">${stops}</linearGradient>`
          : `<radialGradient id="g${i}" gradientUnits="userSpaceOnUse" cx="${n(p.cx)}" cy="${n(p.cy)}" r="${n(p.r)}">${stops}</radialGradient>`,
      );
      paint = `url(#g${i})`;
    }
    const g = sh.g;
    const stroked = g.t === "ring" || g.t === "line" || g.t === "rectStroke";
    const look = stroked
      ? `fill="none" stroke="${paint}" stroke-width="${n(g.sw)}"${opacity ? ` stroke-opacity="${opacity}"` : ""}${g.t === "line" ? ' stroke-linecap="round"' : ""}`
      : `fill="${paint}"${opacity ? ` fill-opacity="${opacity}"` : ""}`;
    let extra = "";
    if (sh.shadow) {
      defs.push(`<filter id="f${i}" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="${n(sh.shadow.sigma)}"/></filter>`);
      extra = ` filter="url(#f${i})" transform="translate(0 ${n(sh.shadow.dy)})"`;
    }
    let el: string;
    switch (g.t) {
      case "rect":
      case "rectStroke":
        el = `<rect x="${n(g.x)}" y="${n(g.y)}" width="${n(g.w)}" height="${n(g.h)}" rx="${n(g.r)}"`;
        break;
      case "circle":
      case "ring":
        el = `<circle cx="${n(g.cx)}" cy="${n(g.cy)}" r="${n(g.r)}"`;
        break;
      case "line":
        el = `<path d="M${n(g.x1)} ${n(g.y1)}L${n(g.x2)} ${n(g.y2)}"`;
        break;
      case "sector": {
        const a0 = (g.a0 * Math.PI) / 180;
        const a1 = (g.a1 * Math.PI) / 180;
        const p0 = [g.cx + g.r * Math.cos(a0), g.cy + g.r * Math.sin(a0)];
        const p1 = [g.cx + g.r * Math.cos(a1), g.cy + g.r * Math.sin(a1)];
        el = `<path d="M${n(g.cx)} ${n(g.cy)}L${n(p0[0]!)} ${n(p0[1]!)}A${n(g.r)} ${n(g.r)} 0 0 1 ${n(p1[0]!)} ${n(p1[1]!)}Z"`;
        break;
      }
    }
    body.push(`${el} ${look}${extra}/>`);
  });
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">` +
    (defs.length ? `<defs>${defs.join("")}</defs>` : "") +
    body.join("") +
    `</svg>\n`
  );
}

// ---------- PNG ----------

// Signed distance to a rounded rectangle (negative inside).
function sdRect(px: number, py: number, s: { x: number; y: number; w: number; h: number; r: number }): number {
  const hw = s.w / 2;
  const hh = s.h / 2;
  const r = Math.min(s.r, hw, hh);
  const qx = Math.abs(px - (s.x + hw)) - (hw - r);
  const qy = Math.abs(py - (s.y + hh)) - (hh - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const len2 = vx * vx + vy * vy;
  const t = len2 === 0 ? 0 : Math.min(1, Math.max(0, ((px - x1) * vx + (py - y1) * vy) / len2));
  return Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy));
}

/** Signed distance; stroke widths are at least minW canvas units, so thin lines stay visible at small sizes. */
function sd(g: Geo, x: number, y: number, minW: number): number {
  switch (g.t) {
    case "rect":
      return sdRect(x, y, g);
    case "rectStroke":
      return Math.abs(sdRect(x, y, g)) - g.sw / 2;
    case "circle":
      return Math.hypot(x - g.cx, y - g.cy) - Math.max(g.r, minW * 0.8);
    case "ring":
      return Math.abs(Math.hypot(x - g.cx, y - g.cy) - g.r) - Math.max(g.sw, minW) / 2;
    case "line":
      return sdSegment(x, y, g.x1, g.y1, g.x2, g.y2) - Math.max(g.sw, minW) / 2;
    case "sector": {
      const px = x - g.cx;
      const py = y - g.cy;
      const a0 = (g.a0 * Math.PI) / 180;
      const a1 = (g.a1 * Math.PI) / 180;
      // Inside when clockwise of the a0 edge and counterclockwise of the a1 edge.
      const d0 = -(Math.cos(a0) * py - Math.sin(a0) * px);
      const d1 = -(px * Math.sin(a1) - py * Math.cos(a1));
      return Math.max(Math.hypot(px, py) - g.r, d0, d1);
    }
  }
}

function bounds(g: Geo): [number, number, number, number] {
  switch (g.t) {
    case "rect":
    case "rectStroke":
      return [g.x, g.y, g.x + g.w, g.y + g.h];
    case "circle":
    case "sector":
      return [g.cx - g.r, g.cy - g.r, g.cx + g.r, g.cy + g.r];
    case "ring":
      return [g.cx - g.r, g.cy - g.r, g.cx + g.r, g.cy + g.r];
    case "line":
      return [Math.min(g.x1, g.x2), Math.min(g.y1, g.y2), Math.max(g.x1, g.x2), Math.max(g.y1, g.y2)];
  }
}

function stopsAt(stops: Stop[], t: number): [number, number, number, number] {
  if (t <= stops[0]![0]) return [...stops[0]![1], stops[0]![2]];
  for (let i = 1; i < stops.length; i++) {
    const [o1, c1, a1] = stops[i]!;
    if (t <= o1) {
      const [o0, c0, a0] = stops[i - 1]!;
      const f = o1 === o0 ? 1 : (t - o0) / (o1 - o0);
      return [c0[0] + (c1[0] - c0[0]) * f, c0[1] + (c1[1] - c0[1]) * f, c0[2] + (c1[2] - c0[2]) * f, a0 + (a1 - a0) * f];
    }
  }
  const last = stops[stops.length - 1]!;
  return [...last[1], last[2]];
}

function paintAt(p: Paint, x: number, y: number): [number, number, number, number] {
  if (p.t === "solid") return [p.c[0], p.c[1], p.c[2], p.a];
  if (p.t === "linear") {
    const vx = p.x2 - p.x1;
    const vy = p.y2 - p.y1;
    const t = ((x - p.x1) * vx + (y - p.y1) * vy) / (vx * vx + vy * vy || 1);
    return stopsAt(p.stops, Math.min(1, Math.max(0, t)));
  }
  return stopsAt(p.stops, Math.min(1, Math.hypot(x - p.cx, y - p.cy) / p.r));
}

// Complementary error function (Abramowitz and Stegun 7.1.26), for the blurred shadow edge.
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * z);
  const y = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-z * z);
  return x >= 0 ? y : 2 - y;
}

/** RGBA pixels (not premultiplied) of the icon at size x size. */
export function iconPixels(size: number, kind: IconKind = "any"): Uint8Array {
  if (!Number.isInteger(size) || size < 1 || size > 2048) throw new Error(`bad icon size: ${size}`);
  const k = 1024 / size; // canvas units per pixel
  const minW = 1.2 * k; // thinnest line: 1.2 px
  const list = shapes(kind).filter((s) => !(s.minSize && size < s.minSize));
  // Premultiplied RGBA in floats.
  const acc = new Float32Array(size * size * 4);
  for (const sh of list) {
    const blur = sh.shadow ? sh.shadow.sigma * 3 : 0;
    const dy = sh.shadow?.dy ?? 0;
    const pad = blur + Math.max(minW, k) * 2;
    const [bx0, by0, bx1, by1] = bounds(sh.g);
    const xa = Math.max(0, Math.floor((bx0 - pad) / k));
    const xb = Math.min(size - 1, Math.ceil((bx1 + pad) / k));
    const ya = Math.max(0, Math.floor((by0 + dy - pad) / k));
    const yb = Math.min(size - 1, Math.ceil((by1 + dy + pad) / k));
    for (let py = ya; py <= yb; py++) {
      for (let px = xa; px <= xb; px++) {
        const cx = (px + 0.5) * k;
        const cy = (py + 0.5) * k;
        const d = sd(sh.g, cx, cy - dy, minW);
        const cover = sh.shadow ? 0.5 * erfc(d / (sh.shadow.sigma * Math.SQRT2)) : Math.min(1, Math.max(0, 0.5 - d / k));
        if (cover <= 0.0005) continue;
        const [r, g, b, a0] = paintAt(sh.p, cx, cy);
        const a = a0 * cover;
        if (a <= 0) continue;
        const i = (py * size + px) * 4;
        const keep = 1 - a;
        acc[i] = r * a + acc[i]! * keep;
        acc[i + 1] = g * a + acc[i + 1]! * keep;
        acc[i + 2] = b * a + acc[i + 2]! * keep;
        acc[i + 3] = a + acc[i + 3]! * keep;
      }
    }
  }
  const px = new Uint8Array(size * size * 4);
  for (let i = 0; i < acc.length; i += 4) {
    const a = acc[i + 3]!;
    if (a <= 0) continue;
    px[i] = Math.round(Math.min(255, acc[i]! / a));
    px[i + 1] = Math.round(Math.min(255, acc[i + 1]! / a));
    px[i + 2] = Math.round(Math.min(255, acc[i + 2]! / a));
    px[i + 3] = Math.round(Math.min(1, a) * 255);
  }
  return px;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** PNG (RGBA, 8 bit) of the icon at size x size. */
export function iconPng(size: number, kind: IconKind = "any"): Uint8Array<ArrayBuffer> {
  const px = iconPixels(size, kind);
  const raw = new Uint8Array(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    raw.set(px.subarray(y * size * 4, (y + 1) * size * 4), y * (size * 4 + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, size);
  v.setUint32(4, size);
  ihdr.set([8, 6, 0, 0, 0], 8); // 8 bit, RGBA, deflate, no filter, no interlace
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** The icon files the server serves, by path (any ?v= query is ignored). */
export const ICON_ROUTES: Record<string, { size: number; kind: IconKind }> = {
  "/icons/icon-192.png": { size: 192, kind: "any" },
  "/icons/icon-512.png": { size: 512, kind: "any" },
  "/icons/maskable-192.png": { size: 192, kind: "maskable" },
  "/icons/maskable-512.png": { size: 512, kind: "maskable" },
  "/icons/favicon-32.png": { size: 32, kind: "favicon" },
  // Safari and iOS want an opaque, full-bleed square here; they round it.
  "/apple-touch-icon.png": { size: 180, kind: "maskable" },
};
