import { describe, expect, test } from "bun:test";
import { ansiToHtml, escapeHtml, sanitizeForTerminal } from "../src/ansi.ts";

describe("ansiToHtml", () => {
  test("escapes HTML in pane text", () => {
    const out = ansiToHtml(`<script>alert("x")</script> & 'q'`);
    expect(out).not.toContain("<script>");
    expect(out).toBe("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;");
  });
  test("escapes inside colored spans", () => {
    expect(ansiToHtml("\u001b[31m<b>\u001b[0m")).toBe('<span style="color:#cd3131">&lt;b&gt;</span>');
  });
  test("basic, bright, 256 and truecolor", () => {
    expect(ansiToHtml("\u001b[92mok")).toBe('<span style="color:#23d18b">ok</span>');
    expect(ansiToHtml("\u001b[38;5;196mr")).toBe('<span style="color:#ff0000">r</span>');
    expect(ansiToHtml("\u001b[48;2;1;2;3mb")).toBe('<span style="background:#010203">b</span>');
    expect(ansiToHtml("\u001b[1;4mx")).toBe('<span style="font-weight:bold;text-decoration:underline">x</span>');
  });
  test("reset and empty SGR", () => {
    expect(ansiToHtml("\u001b[31ma\u001b[mb")).toBe('<span style="color:#cd3131">a</span>b');
  });
  test("drops cursor moves, OSC links and control bytes", () => {
    expect(ansiToHtml("a\u001b[2Kb\u001b]8;;http://x\u0007c\u001b]8;;\u0007\u0007d\r")).toBe("abcd");
  });
  test("a style attribute cannot be broken out of", () => {
    // Colors come only from fixed tables or numbers, never from pane text.
    expect(ansiToHtml('\u001b[38;2;999;-1;"mx')).not.toContain('"m');
  });
  test("escapeHtml", () => expect(escapeHtml("<&>")).toBe("&lt;&amp;&gt;"));
});

describe("sanitizeForTerminal", () => {
  test("keeps SGR and text, CR LF line ends", () => {
    expect(sanitizeForTerminal("\u001b[31mred\u001b[0m\nnext")).toBe("\u001b[31mred\u001b[0m\r\nnext");
  });
  test("drops cursor moves, OSC (links, title, clipboard), private modes and control bytes", () => {
    const evil = "a\u001b[2J\u001b[H\u001b]52;c;ZXZpbA==\u0007b\u001b]0;title\u0007c\u001b[?1049hd\u0007\re";
    expect(sanitizeForTerminal(evil)).toBe("abcde");
  });
});
