// Writes the app icon files from src/icon.ts into a folder.
// Usage: bun scripts/render-icons.ts <out-dir>
//   <out-dir>/favicon.svg, icon.svg, maskable.svg, icon-*.png, maskable-*.png, apple-touch-icon.png
//   <out-dir>/AppIcon.iconset/ (for iconutil, used by scripts/build-menubar.sh)
// The server draws the same icons in memory, so nothing here goes into git.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ICON_ROUTES, iconPng, iconSvg } from "../src/icon.ts";

const out = process.argv[2];
if (!out) {
  console.error("usage: bun scripts/render-icons.ts <out-dir>");
  process.exit(2);
}
const dir = resolve(out);
const iconset = join(dir, "AppIcon.iconset");
mkdirSync(iconset, { recursive: true });

writeFileSync(join(dir, "favicon.svg"), iconSvg("favicon"));
writeFileSync(join(dir, "icon.svg"), iconSvg("any"));
writeFileSync(join(dir, "maskable.svg"), iconSvg("maskable"));
for (const [path, spec] of Object.entries(ICON_ROUTES)) {
  writeFileSync(join(dir, path.split("/").pop()!), iconPng(spec.size, spec.kind));
}
// macOS app icon sizes: 16, 32, 128, 256, 512 points at 1x and 2x.
for (const pt of [16, 32, 128, 256, 512]) {
  writeFileSync(join(iconset, `icon_${pt}x${pt}.png`), iconPng(pt, "any"));
  writeFileSync(join(iconset, `icon_${pt}x${pt}@2x.png`), iconPng(pt * 2, "any"));
}
console.log(`Wrote icons to ${dir}`);
