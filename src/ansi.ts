// SGR color codes to HTML. tmux capture-pane -e has already rendered the
// screen, so only color and style escapes remain. Every other escape is
// dropped. All text is HTML-escaped, so pane text can never become markup.
// A small local converter instead of ansi_up keeps the server free of packages.

const BASIC = [
  "#1e1e1e", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
  "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
];

function color256(n: number): string {
  if (n < 16) return BASIC[n];
  if (n < 232) {
    const i = n - 16;
    const steps = [0, 95, 135, 175, 215, 255];
    const r = steps[Math.floor(i / 36)];
    const g = steps[Math.floor(i / 6) % 6];
    const b = steps[i % 6];
    return rgb(r, g, b);
  }
  const v = 8 + (n - 232) * 10;
  return rgb(v, v, v);
}

function rgb(r: number, g: number, b: number): string {
  const c = (x: number) => Math.max(0, Math.min(255, x | 0)).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface Style {
  fg: string | null;
  bg: string | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
}

const reset = (): Style => ({ fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false });

function applySgr(style: Style, params: number[]): void {
  if (params.length === 0) params = [0];
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p === 0) Object.assign(style, reset());
    else if (p === 1) style.bold = true;
    else if (p === 2) style.dim = true;
    else if (p === 3) style.italic = true;
    else if (p === 4) style.underline = true;
    else if (p === 7) style.inverse = true;
    else if (p === 22) { style.bold = false; style.dim = false; }
    else if (p === 23) style.italic = false;
    else if (p === 24) style.underline = false;
    else if (p === 27) style.inverse = false;
    else if (p >= 30 && p <= 37) style.fg = BASIC[p - 30];
    else if (p === 39) style.fg = null;
    else if (p >= 40 && p <= 47) style.bg = BASIC[p - 40];
    else if (p === 49) style.bg = null;
    else if (p >= 90 && p <= 97) style.fg = BASIC[p - 90 + 8];
    else if (p >= 100 && p <= 107) style.bg = BASIC[p - 100 + 8];
    else if (p === 38 || p === 48) {
      const mode = params[i + 1];
      let col: string | null = null;
      if (mode === 5 && params[i + 2] !== undefined) {
        col = color256(params[i + 2] & 255);
        i += 2;
      } else if (mode === 2 && params[i + 4] !== undefined) {
        col = rgb(params[i + 2], params[i + 3], params[i + 4]);
        i += 4;
      } else {
        i = params.length; // malformed, stop
      }
      if (col) {
        if (p === 38) style.fg = col;
        else style.bg = col;
      }
    }
  }
}

function openTag(s: Style): string {
  let fg = s.fg;
  let bg = s.bg;
  if (s.inverse) [fg, bg] = [bg ?? "#e5e5e5", fg ?? "#1e1e1e"];
  const css: string[] = [];
  if (fg) css.push(`color:${fg}`);
  if (bg) css.push(`background:${bg}`);
  if (s.bold) css.push("font-weight:bold");
  if (s.dim) css.push("opacity:.7");
  if (s.italic) css.push("font-style:italic");
  if (s.underline) css.push("text-decoration:underline");
  return css.length ? `<span style="${css.join(";")}">` : "";
}

// CSI sequences (any final byte), OSC sequences, and lone two-byte escapes.
// eslint-disable-next-line no-control-regex
const ESCAPE = /\u001b\[([0-9;:?]*)([ -/]*)([@-~])|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/** Converts captured pane text with SGR escapes to safe HTML. */
export function ansiToHtml(text: string): string {
  let out = "";
  const style = reset();
  let open = "";
  let last = 0;
  const emit = (chunk: string) => {
    // Drop remaining control characters except newline and tab.
    // eslint-disable-next-line no-control-regex
    const clean = chunk.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
    if (!clean) return;
    out += open ? `${open}${escapeHtml(clean)}</span>` : escapeHtml(clean);
  };
  ESCAPE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ESCAPE.exec(text)) !== null) {
    emit(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[3] === "m" && !m[2] && !(m[1] ?? "").includes("?")) {
      const params = (m[1] ?? "")
        .split(/[;:]/)
        .filter((x) => x !== "")
        .map((x) => Number(x) || 0);
      applySgr(style, params);
      open = openTag(style);
    }
  }
  emit(text.slice(last));
  return out;
}

/**
 * Text for the xterm.js detail view: keeps SGR color codes and plain text,
 * drops every other escape (cursor moves, OSC links, title changes,
 * clipboard requests) and every control byte except newline and tab.
 * Newlines become CR LF so each line starts at column 0.
 */
export function sanitizeForTerminal(text: string): string {
  let out = "";
  let last = 0;
  ESCAPE.lastIndex = 0;
  let m: RegExpExecArray | null;
  // eslint-disable-next-line no-control-regex
  const clean = (chunk: string) => chunk.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  while ((m = ESCAPE.exec(text)) !== null) {
    out += clean(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[3] === "m" && !m[2] && !(m[1] ?? "").includes("?")) out += m[0];
  }
  out += clean(text.slice(last));
  return out.replace(/\n/g, "\r\n");
}
