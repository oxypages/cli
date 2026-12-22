#!/usr/bin/env node
// Copies the build toolchain from a builder checkout into toolchain/ (maintainers only):
//   node scripts/sync-toolchain.mjs ../builder
// The builder's scripts/toolchain.mjs decides the files and the id; npm never publishes a file
// named .npmrc, so that one is stored as npmrc.txt (src/toolchain.js maps it back).
import { execFileSync } from "node:child_process";
import { existsSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const builder = resolve(process.argv[2] ?? "../builder");
const dest = resolve(fileURLToPath(new URL("../toolchain", import.meta.url)));
// Checked before anything is removed: a mistyped path must not leave the CLI without its toolchain.
if (!existsSync(join(builder, "scripts", "toolchain.mjs"))) {
  console.error(`No builder checkout at ${builder}. Usage: node scripts/sync-toolchain.mjs ../builder`);
  process.exit(1);
}
rmSync(dest, { recursive: true, force: true });
const out = execFileSync(process.execPath, [join(builder, "scripts", "toolchain.mjs"), "export", dest], { encoding: "utf8" });
renameSync(join(dest, "container/oxy-ssr/.npmrc"), join(dest, "container/oxy-ssr/npmrc.txt"));
console.log(`toolchain ${JSON.parse(out).id} copied from ${builder}`);
