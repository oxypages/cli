// The OxyPages server-rendering build toolchain (2026-12-19): the builder's own build files,
// copied into this package (toolchain/, from builder scripts/toolchain.mjs), plus the pinned
// @opennextjs/cloudflare and wrangler installed from the builder's lockfile into a cache folder
// owned by the CLI. The project's package.json and node_modules are never used for them, so a
// local OpenNext version cannot take part in the build.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const TOOLCHAIN_SRC = fileURLToPath(new URL("../toolchain/", import.meta.url));
/** npm never publishes a file named .npmrc: the copy keeps it as npmrc.txt. */
const DISK_NAME = { "container/oxy-ssr/.npmrc": "container/oxy-ssr/npmrc.txt" };
const onDisk = (f) => DISK_NAME[f] ?? f;

/** Same function as the builder's scripts/toolchain.mjs toolchainId (byte for byte). */
export function toolchainId(read, files, format = 1) {
  const h = createHash("sha256");
  for (const f of files) {
    const b = read(f);
    h.update(f);
    h.update("\0");
    h.update(String(b.length));
    h.update("\0");
    h.update(b);
  }
  return `tc${format}-${h.digest("hex").slice(0, 16)}`;
}

/** toolchain.json, checked against the files beside it. Throws when the copy is damaged. */
export function vendoredToolchain(src = TOOLCHAIN_SRC) {
  const info = JSON.parse(readFileSync(join(src, "toolchain.json"), "utf8"));
  const id = toolchainId((f) => readFileSync(join(src, onDisk(f))), info.files, info.format);
  if (id !== info.id) throw new Error(`This copy of the OxyPages CLI is damaged (toolchain ${id}, expected ${info.id}). Reinstall it: npx oxypages@latest`);
  return info;
}

export function cacheRoot() {
  if (process.env.OXYPAGES_CACHE_DIR) return process.env.OXYPAGES_CACHE_DIR;
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, "oxypages", "cache");
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "oxypages");
}

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

/** The installed pinned packages match the toolchain's versions. */
function installedOk(ssrRoot, info) {
  const on = readJson(join(ssrRoot, "node_modules", "@opennextjs", "cloudflare", "package.json"));
  const wr = readJson(join(ssrRoot, "node_modules", "wrangler", "package.json"));
  return on?.version === info.opennext && wr?.version === info.wrangler;
}

/**
 * The toolchain, ready to run: { id, opennext, wrangler, buildScript, ssrRoot, dir }.
 * First use: copies the files and runs `npm ci` on the builder's lockfile (a few minutes,
 * once per toolchain version). Layout mirrors the build image: <dir>/container = /opt/oxy,
 * <dir>/ssr = /opt/oxy-ssr (node_modules + oxy-cache/).
 */
export function ensureToolchain(log, { src = TOOLCHAIN_SRC, root = cacheRoot(), npm = "npm" } = {}) {
  const info = vendoredToolchain(src);
  const dir = join(root, "toolchain", info.id);
  const ready = { id: info.id, opennext: info.opennext, wrangler: info.wrangler, dir, buildScript: join(dir, "container", "build.mjs"), ssrRoot: join(dir, "ssr") };
  if (existsSync(join(dir, ".ready")) && installedOk(ready.ssrRoot, info)) return ready;

  log(`Installing the OxyPages build toolchain ${info.id} (@opennextjs/cloudflare ${info.opennext}, wrangler ${info.wrangler}) - once per version`);
  const tmp = `${dir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  for (const f of info.files) {
    const to = join(tmp, f);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, readFileSync(join(src, onDisk(f))));
  }
  // The image's /opt/oxy-ssr: the pinned packages + our OpenNext cache overrides beside them.
  const ssr = join(tmp, "ssr");
  mkdirSync(ssr, { recursive: true });
  // patch-opennext.mjs is the package's postinstall (fixes we carry until OpenNext ships them).
  for (const f of ["package.json", "package-lock.json", ".npmrc", "patch-opennext.mjs"]) {
    if (existsSync(join(tmp, "container", "oxy-ssr", f))) cpSync(join(tmp, "container", "oxy-ssr", f), join(ssr, f));
  }
  cpSync(join(tmp, "container", "oxy-cache"), join(ssr, "oxy-cache"), { recursive: true });
  const r = spawnSync(npm, ["ci", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: ssr, stdio: ["ignore", 2, 2], shell: process.platform === "win32" });
  if (r.error || r.status !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`Installing the OxyPages build toolchain failed (npm ci ${r.error ? r.error.message : `exit code ${r.status}`}). Check your connection and run the build again.`);
  }
  if (!installedOk(ssr, info)) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error("The OxyPages build toolchain installed the wrong versions. Run the build again; if it repeats, update the CLI (npx oxypages@latest).");
  }
  writeFileSync(join(tmp, ".ready"), new Date().toISOString() + "\n");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  renameSync(tmp, dir);
  return ready;
}
