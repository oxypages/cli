#!/usr/bin/env node
// OxyPages build runner - runs once inside a throwaway Cloudflare Container
// (src/container.ts), then exits. No dependencies beyond Node 22.
//
//   container mode:  node build.mjs            (OXY_PROJECT_ID + OXY_BUILD_ID set)
//   spike mode:      node build.mjs --local <projectDir> [--preset-json '<Preset>'] [--report out.json] [--ssr | --auto]
//                    install + build + manifest only: no clone, no upload, logs to stdout.
//                    --ssr builds Next.js for server rendering (next-ssr.mjs), as a job with `ssr` would;
//                    --auto lets the build pick static or server (next-auto.mjs), as a job with `ssr.auto` would
//   test mode:       OXY_CHANNEL_BASE=http://127.0.0.1:PORT/v1/p/b node build.mjs --local <projectDir>
//                    no clone, but the job, logs, manifest, uploads and finalize all go through
//                    the given channel (test/build-runner.test.ts runs a fake one)
//
// Stages: fetch job -> shallow clone -> resolve rootDir -> pick Node ->
// restore build cache -> install -> build -> (save build cache, in parallel
// with:) manifest of outputDir (sha256 per file) -> POST manifest -> PUT
// missing files to the presigned URLs -> POST finalize. Every line of child
// output is masked (build-variable values -> ***) before it leaves this
// process; the Durable Object masks again.
//
// Exit codes (src/jobs.ts EXIT_CODES -> builds.error_code):
//   0 deployed | 10 clone_failed | 11 root_dir_missing | 12 install_failed
//   13 build_failed | 14 output_missing | 15 upload_failed | 16 finalize_rejected
//   17 timeout | 18 install_network | 19 server_features | 20 ssr_too_large
//   21 ssr_unsupported | 22 source_failed | 1 internal
//
// A direct upload (job.source, `npx oxypages` on a Next.js app that needs a server) has no
// clone: stage 1 asks the channel for a short-lived link, downloads the .tar.gz, checks its
// size and sha256 and unpacks it (fetchSource). Everything after is the same build.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { cp, mkdir, mkdtemp, open, readFile, readdir, lstat, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pickNode, SUPPORTED_MAJORS } from "./node-version.mjs";
import { exportDir, forceNextExport, serverFeatureFailure } from "./next-export.mjs";
import { applyBuildSettings, carryConfigIntoOutput, findConfig } from "./project-config.mjs";
import { cloneRetryDelay } from "./clone-retry.mjs";
import { stabilizeNextBuildId } from "./stable-build-id.mjs";
import { cacheComponentsHint, runNextSsr } from "./next-ssr.mjs";
import {
  autoOf,
  configHintsExport,
  decisionLine,
  distDirOf,
  exportStillNeedsServer,
  FIRST_SERVER_LINE,
  firstBuildOf,
  firstLine,
  readServerNeeds,
  renderingRecord,
  snapshotNextConfig,
  STATIC_PRESET_SERVER_FEATURES,
  switchLine,
  USER_EXPORT_SERVER_FEATURES,
  userOutputOf,
} from "./next-auto.mjs";

// An exact-lockfile cache younger than this is not saved again (cacheSave).
const CACHE_FRESH_MS = 24 * 60 * 60_000;
const EXIT = { ok: 0, internal: 1, clone: 10, rootDir: 11, install: 12, build: 13, output: 14, upload: 15, finalize: 16, timeout: 17, installNetwork: 18, serverFeatures: 19, ssrTooLarge: 20, ssrUnsupported: 21, source: 22 };

// An install that died on the network or inside Node.js itself, not on the
// project (2026-11-16: pnpm on Node 24 hit undici's assert(!this.paused)).
// Retried twice (2026-12-14); still failing -> install_network, with wording that does not
// blame package.json.
const TRANSIENT_INSTALL_RE =
  /ERR_ASSERTION[\s\S]*undici|internal\/deps\/undici|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ERR_SOCKET|socket hang up|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_\d+|ERR_PNPM_TARBALL|ERR_PNPM_\w*NETWORK\w*|Could not download the (pnpm|yarn) \S+ binary|Could not reach https?:\/\/registry\.|npm (ERR!|error) network|request to https?:\/\/registry\.\S+ failed|\b50[234] (Bad Gateway|Service Unavailable|Gateway Time-?out)/i;
class StageError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const args = process.argv.slice(2);
const LOCAL = args[0] === "--local";
const argOf = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};

const PROJECT_ID = process.env.OXY_PROJECT_ID;
const BUILD_ID = process.env.OXY_BUILD_ID;
const CHANNEL = process.env.OXY_CHANNEL_BASE || `http://builder.internal/v1/${PROJECT_ID}/${BUILD_ID}`;
// The channel is used in the container, and in --local only when a test points it somewhere.
const USE_CHANNEL = !LOCAL || Boolean(process.env.OXY_CHANNEL_BASE);
const WORK = process.env.OXY_WORKDIR || "/work";
// Scratch space for cache archives: next to the repo in the container, the OS temp dir locally.
const CACHE_TMP = process.env.OXY_CACHE_TMP || (LOCAL ? tmpdir() : WORK);

// ---- logging -------------------------------------------------------------------

let mask = (s) => s;
/** The same rule as src/jobs.ts maskParts: whole values, and each line of a value with several lines. */
function maskParts(values) {
  const parts = new Set();
  for (const v of values) {
    if (typeof v !== "string" || v.length < 4) continue;
    parts.add(v);
    if (!/[\r\n]/.test(v)) continue;
    for (const raw of v.split(/\r\n|\r|\n/)) {
      const line = raw.trim();
      if (line.length >= 8 && !/^-----(BEGIN|END) [^-]*-----$/.test(line)) parts.add(line);
    }
  }
  return [...parts].sort((a, b) => b.length - a.length);
}
function makeMasker(values) {
  const secrets = maskParts(values);
  return (line) => {
    let out = line;
    for (const s of secrets) if (out.includes(s)) out = out.split(s).join("***");
    return out;
  };
}

let pending = [];
let flushing = null;
async function flush() {
  if (!USE_CHANNEL || pending.length === 0) return;
  const lines = pending;
  pending = [];
  try {
    await fetch(`${CHANNEL}/log`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ lines }) });
  } catch {
    // The channel is down: keep going, the build result still reports.
  }
}
const flushTimer = !USE_CHANNEL ? null : setInterval(() => {
  if (!flushing) flushing = flush().finally(() => (flushing = null));
}, 500);

function log(line) {
  const masked = mask(String(line));
  if (LOCAL) process.stdout.write(masked + "\n");
  if (USE_CHANNEL) {
    pending.push(masked);
    if (pending.length >= 500 && !flushing) flushing = flush().finally(() => (flushing = null));
  }
}

// ---- children --------------------------------------------------------------------

const children = new Set();
function killAll(signal = "SIGTERM") {
  for (const c of children) {
    try {
      process.kill(-c.pid, signal); // the whole process group
    } catch {
      /* gone */
    }
  }
}

/** Runs `cmd` through sh in its own process group; streams masked output. Resolves the exit code. */
function run(cmd, { cwd, env, label, tail, tailMax = 80 }) {
  return new Promise((resolve) => {
    log(`$ ${cmd}`);
    const child = spawn("sh", ["-c", cmd], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    const onData = (buf) => {
      const text = buf.toString("utf8");
      for (const l of text.split(/\r?\n/)) {
        if (!l.length) continue;
        log(l.length > 4000 ? l.slice(0, 4000) + " [line truncated]" : l);
        // Optional: keep the last lines for the caller (install retry check).
        if (tail) {
          tail.push(l.slice(0, 1000));
          if (tail.length > tailMax) tail.shift();
        }
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", (code, signal) => {
      children.delete(child);
      if (signal) log(`[${label}] stopped by ${signal}`);
      resolve(code ?? 1);
    });
    child.on("error", (e) => {
      children.delete(child);
      log(`[${label}] could not start: ${e.message}`);
      resolve(127);
    });
  });
}

// ---- helpers -----------------------------------------------------------------------

async function channel(kind, body) {
  const res = await fetch(`${CHANNEL}/${kind}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, json, text };
}

/** Resolves `rel` under `base` and refuses anything that escapes it (.., symlinks). */
async function inside(base, rel, code, what) {
  const target = path.resolve(base, rel || ".");
  if (target !== base && !target.startsWith(base + path.sep)) throw new StageError(code, `${what} "${rel}" points outside the repository.`);
  if (!existsSync(target)) throw new StageError(code, `${what} "${rel}" does not exist.`);
  const real = await realpath(target);
  const realBase = await realpath(base);
  if (real !== realBase && !real.startsWith(realBase + path.sep)) throw new StageError(code, `${what} "${rel}" points outside the repository.`);
  if (!(await stat(real)).isDirectory()) throw new StageError(code, `${what} "${rel}" is not a folder.`);
  return real;
}

function detectInstall(dir) {
  const has = (f) => existsSync(path.join(dir, f));
  if (has("pnpm-lock.yaml")) return "pnpm install --frozen-lockfile";
  if (has("bun.lock") || has("bun.lockb")) return "bun install --frozen-lockfile";
  if (has("yarn.lock")) return has(".yarnrc.yml") ? "yarn install --immutable" : "yarn install --frozen-lockfile";
  if (has("package-lock.json") || has("npm-shrinkwrap.json")) return "npm ci";
  return "npm install";
}

// ---- Node.js version (node-version.mjs has the rules) -------------------------------

/** What the project asks for: package.json engines.node, the project setting, .nvmrc / .node-version. */
async function nodeRequests(dir, preset) {
  const out = { engines: null, setting: preset.nodeVersion || null, nvmrc: null };
  try {
    const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
    if (pkg.engines?.node) out.engines = String(pkg.engines.node).slice(0, 100);
  } catch {
    /* no package.json */
  }
  for (const f of [".nvmrc", ".node-version"]) {
    const p = path.join(dir, f);
    if (existsSync(p)) {
      out.nvmrc = (await readFile(p, "utf8")).trim().split(/\s+/)[0]?.slice(0, 40) || null;
      break;
    }
  }
  return out;
}

/**
 * The Node.js installs in this image: the one running us, plus
 * <OXY_NODE_ROOT>/<major>/bin/node for each supported major (Dockerfile).
 * { [major]: { version, binDir } }.
 */
function installedNodes() {
  const root = process.env.OXY_NODE_ROOT || "/opt/node";
  const out = {};
  const self = Number(process.versions.node.split(".")[0]);
  out[self] = { version: process.versions.node, binDir: path.dirname(process.execPath) };
  for (const major of SUPPORTED_MAJORS) {
    if (out[major]) continue;
    const bin = path.join(root, String(major), "bin", "node");
    if (!existsSync(bin)) continue;
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000 });
    const v = (r.stdout || "").trim().replace(/^v/, "");
    if (r.status === 0 && v.startsWith(`${major}.`)) out[major] = { version: v, binDir: path.dirname(bin) };
  }
  return out;
}

// ---- build cache -----------------------------------------------------------------------
//
// Two gzip'd tars per build, "home" and "project":
//   home/<path>     package-manager stores (restored BEFORE install)
//   project/<path>  framework caches       (restored AFTER install: npm ci
//                   deletes node_modules, which holds .vite / .cache / .astro)
// node_modules itself is not cached: npm ci wipes it, and the warm-install
// numbers (README spike) come from the stores. The project's Durable Object
// decides which entry is restored and where a save goes (src/jobs.ts
// cachePlan) - a preview never gets production's "project" archive; bytes
// stream through builder.internal/.../cache/<archive>/part/<n>.
// Nothing here can fail a build: every cache problem is a log line.

const HOME_CACHE_PATHS = [".npm/_cacache", ".local/share/pnpm/store", ".cache/yarn", ".yarn/berry/cache", ".bun/install/cache"];
const PROJECT_CACHE_PATHS = [
  ".next/cache",
  ".astro",
  "node_modules/.astro",
  "node_modules/.vite",
  "node_modules/.cache",
  ".parcel-cache",
  ".angular/cache",
  ".turbo/cache",
  ".cache",
];
/**
 * Inside PROJECT_CACHE_PATHS but never carried from one build to the next:
 * Next.js's fetch cache holds the DATA a build fetched (CMS posts, prices).
 * Restored, a fetch with force-cache / revalidate: false - the default for a
 * static export - answers from it, so a rebuild (a CMS deploy hook) kept
 * shipping the old content (our own website, 18 Dec 2026). Every build fetches
 * its data fresh; compiled-code caches (.next/cache/webpack, swc) still carry.
 */
const PROJECT_CACHE_EXCLUDES = [".next/cache/fetch-cache"];
const CACHE_ARCHIVES = ["home", "project"];
const CACHE_WORDS = { home: "package caches", project: "framework caches" };
const LOCKFILES = ["pnpm-lock.yaml", "bun.lock", "bun.lockb", "yarn.lock", "package-lock.json", "npm-shrinkwrap.json"];

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** sha256 prefix of the nearest lockfile (project dir, then up to the repo root), or "none". */
async function lockHash(projectDir, repoDir) {
  for (let dir = projectDir; ; dir = path.dirname(dir)) {
    for (const f of LOCKFILES) {
      const p = path.join(dir, f);
      if (existsSync(p)) return (await hashFile(p)).slice(0, 16);
    }
    if (dir === repoDir || !dir.startsWith(repoDir) || dir === path.dirname(dir)) return "none";
  }
}

/** Runs a program (no shell), quietly. Resolves { code, err } with the last bit of stderr. */
function quiet(cmd, argv, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { stdio: ["ignore", "ignore", "pipe"], detached: true, ...opts });
    children.add(child);
    let err = "";
    child.stderr.on("data", (d) => (err = (err + d.toString("utf8")).slice(-600)));
    child.on("close", (code) => {
      children.delete(child);
      resolve({ code: code ?? 1, err: err.trim() });
    });
    child.on("error", (e) => {
      children.delete(child);
      resolve({ code: 127, err: e.message });
    });
  });
}

function dirIsReal(p) {
  return lstat(p).then(
    (st) => st.isDirectory() && !st.isSymbolicLink(),
    () => false,
  );
}

/** Moves staged cache folders into place; never over something that exists. */
async function moveIn(stageRoot, destRoot, rels) {
  let moved = 0;
  const realStage = await realpath(stageRoot).catch(() => null);
  if (!realStage) return 0;
  for (const rel of rels) {
    const src = path.join(stageRoot, rel);
    const dest = path.join(destRoot, rel);
    if (!(await dirIsReal(src)) || existsSync(dest)) continue;
    const realSrc = await realpath(src).catch(() => "");
    if (!realSrc.startsWith(realStage + path.sep)) continue; // a symlink inside the archive pointing out
    await mkdir(path.dirname(dest), { recursive: true });
    try {
      await rename(src, dest);
    } catch (e) {
      if (e.code !== "EXDEV") continue;
      await cp(src, dest, { recursive: true, verbatimSymlinks: true }).catch(() => {});
    }
    moved++;
  }
  return moved;
}

async function cacheFetch(url, init, signal) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal });
      if (res.ok || res.status < 500 || attempt >= 3) return res;
    } catch (e) {
      if (attempt >= 3 || signal?.aborted) throw e;
    }
    await new Promise((r) => setTimeout(r, 500 * attempt));
  }
}

/**
 * Lookup + restore. Returns the session (what the DO allowed, where the
 * staged tree is), or null when the cache is unavailable.
 */
async function cacheRestore({ projectDir, repoDir, home, nodeMajor, budgetMs }) {
  const lock = await lockHash(projectDir, repoDir);
  let look;
  try {
    look = await channel("cache/lookup", { lock, node: nodeMajor });
  } catch (e) {
    log(`[oxypages] Build cache: unavailable (${e.message}) - building without it.`);
    return null;
  }
  if (look.status !== 200 || !look.json?.ok) {
    log(`[oxypages] Build cache: unavailable - building without it.`);
    return null;
  }
  const L = look.json;
  // `hits` missing: a coordinator from before the two archives. Build without the cache.
  const session = { save: Boolean(L.save && L.hits), maxBytes: L.maxBytes, work: null, project: false, unchanged: new Set() };
  if (!L.restore) {
    log("[oxypages] Build cache: not restored (redeploy without cache). A fresh cache is saved after this build.");
    return session;
  }
  const archives = CACHE_ARCHIVES.filter((a) => L.hits?.[a]);
  if (!archives.length) {
    log("[oxypages] Build cache: none yet for this branch - the first build saves one.");
    return session;
  }
  const t0 = Date.now();
  session.work = await mkdtemp(path.join(CACHE_TMP, "restore-"));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), budgetMs);
  const got = (
    await Promise.all(
      archives.map(async (a) => {
        try {
          await fetchArchive(a, L.hits[a], path.join(session.work, a), ac.signal);
          return a;
        } catch (e) {
          log(`[oxypages] Build cache: could not restore the ${CACHE_WORDS[a]} (${ac.signal.aborted ? "took too long" : e.message}) - building without them.`);
          return null;
        }
      }),
    )
  ).filter(Boolean);
  clearTimeout(timer);
  if (!got.length) return session;
  const moved = got.includes("home") ? await moveIn(path.join(session.work, "home", "home"), home, HOME_CACHE_PATHS) : 0;
  session.project = got.includes("project");
  for (const a of got) {
    // Same lockfile, same scope, under a day old: the save after the build
    // would upload the same packages again (95 MB took 33 s on 2026-11-16,
    // after the site was already live). Skip it; a day-old or different
    // lockfile still refreshes the cache.
    const h = L.hits[a];
    if (h.exact && h.source === "branch" && typeof h.ageMs === "number" && h.ageMs < CACHE_FRESH_MS) session.unchanged.add(a);
  }
  const shared = got.includes("home") && L.hits.home.source === "production";
  const from = !shared ? "this branch" : session.project ? "the production branch and this branch" : "the production branch";
  log(
    `[oxypages] Build cache: restored ${mb(got.reduce((n, a) => n + L.hits[a].bytes, 0))} from ${from}${got.every((a) => L.hits[a].exact) ? "" : " (an earlier lockfile)"}${shared && !session.project ? ", package caches only" : ""} in ${ms(Date.now() - t0)}${moved || session.project ? "" : " - nothing in it applied"}.`,
  );
  return session;
}

/** Downloads one archive's parts and unpacks it into `stage`. */
async function fetchArchive(archive, hit, stage, signal) {
  const file = `${stage}.tgz`;
  try {
    for (let i = 0; i < hit.parts; i++) {
      const res = await cacheFetch(`${CHANNEL}/cache/${archive}/part/${i}`, { method: "GET" }, signal);
      if (!res.ok || !res.body) throw new Error(`part ${i} answered ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(file, { flags: i === 0 ? "w" : "a" }));
    }
    const size = (await stat(file)).size;
    if (size !== hit.bytes) throw new Error(`got ${mb(size)} of ${mb(hit.bytes)}`);
    await mkdir(stage);
    const x = await quiet("tar", ["-xzf", file, "-C", stage, "--no-same-owner", "--no-same-permissions"]);
    if (x.code !== 0) throw new Error(`could not unpack it (${x.err.split("\n").pop()})`);
  } finally {
    await rm(file, { force: true });
  }
}

/** After install: the framework caches. */
async function cacheRestoreProject(session, projectDir) {
  if (!session?.work) return;
  if (session.project) await moveIn(path.join(session.work, "project", "project"), projectDir, PROJECT_CACHE_PATHS);
  await rm(session.work, { recursive: true, force: true }).catch(() => {});
  session.work = null;
}

/** Pack + upload + commit, both archives. Resolves when done; never throws. */
async function cacheSave(session, { projectDir, home, budgetMs }) {
  if (!session?.save) return;
  if (session.unchanged.size === CACHE_ARCHIVES.length) {
    log("[oxypages] Build cache: unchanged (same lockfile, saved less than a day ago) - not saved again.");
    return;
  }
  if (budgetMs < 30_000) {
    log("[oxypages] Build cache: not saved - too close to the time limit.");
    return;
  }
  const t0 = Date.now();
  const work = await mkdtemp(path.join(CACHE_TMP, "save-"));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), budgetMs);
  try {
    const pack = path.join(work, "pack");
    await mkdir(pack);
    await symlink(home, path.join(pack, "home"));
    await symlink(projectDir, path.join(pack, "project"));
    const roots = { home: [home, HOME_CACHE_PATHS], project: [projectDir, PROJECT_CACHE_PATHS] };
    const packed = (
      await Promise.all(
        CACHE_ARCHIVES.filter((a) => !session.unchanged.has(a)).map(async (a) => {
          const [root, rels] = roots[a];
          const members = [];
          for (const rel of rels) if (await dirIsReal(path.join(root, rel))) members.push(`${a}/${rel}`);
          if (!members.length) return null;
          const file = path.join(work, `${a}.tgz`);
          // GNU tar (the container's) exits 1 for "file changed as we read it" -
          // the archive is still complete enough for a cache. 2 is a real failure.
          const c = await quiet("tar", ["-czf", file, ...PROJECT_CACHE_EXCLUDES.map((rel) => `--exclude=project/${rel}`), "-C", pack, ...members]);
          if (c.code > 1) throw new Error(`could not pack it (${c.err.split("\n").pop()})`);
          return { archive: a, file, bytes: (await stat(file)).size };
        }),
      )
    ).filter(Boolean);
    if (!packed.length) {
      log("[oxypages] Build cache: nothing to save.");
      return;
    }
    // The limit is for both together; the package stores go first.
    let saved = 0;
    for (const p of packed) {
      if (saved + p.bytes > session.maxBytes) {
        log(`[oxypages] Build cache: ${CACHE_WORDS[p.archive]} not saved - ${mb(saved + p.bytes)} is over the ${mb(session.maxBytes)} limit.`);
        continue;
      }
      await uploadArchive(p, ac.signal);
      saved += p.bytes;
    }
    if (saved) log(`[oxypages] Build cache: saved ${mb(saved)} in ${ms(Date.now() - t0)}.`);
  } catch (e) {
    log(`[oxypages] Build cache: not saved (${ac.signal.aborted ? "took too long" : e.message}).`);
  } finally {
    clearTimeout(timer);
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

async function uploadArchive({ archive, file, bytes }, signal) {
  const begin = await channel("cache/begin", { archive, bytes });
  if (begin.status !== 200 || !begin.json?.ok) throw new Error(begin.json?.error ?? `begin answered ${begin.status}`);
  const sizes = begin.json.parts;
  const fh = await open(file, "r");
  try {
    let offset = 0;
    const offsets = sizes.map((n) => ((offset += n), offset - n));
    await mapLimit(sizes, 2, async (size, i) => {
      const buf = Buffer.alloc(size);
      await fh.read(buf, 0, size, offsets[i]);
      const res = await cacheFetch(`${CHANNEL}/cache/${archive}/part/${i}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: buf }, signal);
      if (!res.ok) throw new Error(`part ${i} answered ${res.status}`);
    });
  } finally {
    await fh.close();
  }
  const commit = await channel("cache/commit", { archive });
  if (commit.status !== 200 || !commit.json?.ok) throw new Error(commit.json?.error ?? `commit answered ${commit.status}`);
}

async function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file)
      .on("data", (d) => h.update(d))
      .on("end", () => resolve(h.digest("hex")))
      .on("error", reject);
  });
}

/** Every regular file under `out`, posix-relative. Symlinks are skipped (and said so). */
async function manifestOf(out) {
  const files = [];
  const skippedLinks = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(out, abs).split(path.sep).join("/");
      const st = await lstat(abs);
      if (st.isSymbolicLink()) {
        skippedLinks.push(rel);
        continue;
      }
      if (st.isDirectory()) await walk(abs);
      else if (st.isFile()) files.push({ path: rel, size: st.size, abs });
    }
  }
  await walk(out);
  for (const f of files) f.sha256 = await hashFile(f.abs);
  return { files, skippedLinks };
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i], i);
      }
    }),
  );
}

const UPLOAD_PARALLEL = 24;
const UPLOAD_BIG_PARALLEL = 4;
const UPLOAD_BIG_BYTES = 1024 * 1024;

async function putWithRetry(u, abs) {
  const body = await readFile(abs);
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(u.url, { method: "PUT", headers: u.headers, body });
      if (res.ok) return;
      if (res.status < 500 || attempt >= 3) throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      if (attempt >= 3) throw new StageError(EXIT.upload, `Upload of ${u.path} failed: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 500 * attempt));
  }
}

const ms = (t) => `${(t / 1000).toFixed(1)}s`;

// ---- direct upload: the source archive ------------------------------------------------

/**
 * Downloads the uploaded source archive into `dest` and unpacks it there. The link comes from
 * the channel ("source": the project DO asks the API, which presigns a GET for a few minutes,
 * only while this build runs); the bytes must match the job's size and sha256 exactly. A
 * network failure is tried again twice. Throws StageError(EXIT.source) with plain words.
 */
async function fetchSource(source, dest, scratch) {
  const MiB = 1024 * 1024;
  const archive = path.join(scratch, `source-${process.pid}.tar.gz`);
  let lastProblem = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await new Promise((r) => setTimeout(r, attempt * 3000));
    let link;
    try {
      link = await channel("source", {});
    } catch (e) {
      lastProblem = `the build service did not answer (${e && e.message ? e.message : e})`;
      continue;
    }
    if (link.status !== 200 || !link.json || typeof link.json.url !== "string") {
      const why = (link.json && link.json.error) || `answer ${link.status}`;
      // 404/409/410: the archive is gone or the build was stopped; asking again cannot help.
      if ([404, 409, 410].includes(link.status)) throw new StageError(EXIT.source, `The uploaded project files are not available any more (${why}). Deploy again from your computer.`);
      lastProblem = why;
      continue;
    }
    let res;
    try {
      res = await fetch(link.json.url);
    } catch (e) {
      lastProblem = `download failed (${e && e.message ? e.message : e})`;
      continue;
    }
    if (!res.ok || !res.body) {
      lastProblem = `download answered ${res.status}`;
      await res.body?.cancel().catch(() => {});
      continue;
    }
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      await pipeline(
        Readable.fromWeb(res.body),
        async function* (chunks) {
          for await (const c of chunks) {
            bytes += c.length;
            if (bytes > source.bytes) throw new Error("larger than the upload");
            hash.update(c);
            yield c;
          }
        },
        createWriteStream(archive),
      );
    } catch (e) {
      lastProblem = `download stopped (${e && e.message ? e.message : e})`;
      continue;
    }
    const digest = hash.digest("hex");
    if (bytes !== source.bytes || digest !== source.sha256) {
      await rm(archive, { force: true });
      throw new StageError(EXIT.source, "The uploaded project files do not match what the command line sent (size or checksum). Deploy again from your computer.");
    }
    await mkdir(dest, { recursive: true });
    // Never as root's owner or with the archive's modes; GNU tar also refuses members with ".." or absolute names.
    const x = await quiet("tar", ["-xzf", archive, "-C", dest, "--no-same-owner", "--no-same-permissions"]);
    await rm(archive, { force: true });
    if (x.code !== 0) throw new StageError(EXIT.source, `Could not unpack the uploaded project files${x.err ? ` (${x.err.split("\n")[0].slice(0, 200)})` : ""}. Deploy again from your computer.`);
    return { bytes, mb: (bytes / MiB).toFixed(1) };
  }
  throw new StageError(EXIT.source, `Could not download the uploaded project files (${lastProblem || "unknown error"}). Deploy again from your computer.`);
}

// ---- Next.js: static export wrap, automatic rendering (next-auto.mjs) --------------------------

/** forceNextExport with today's log lines. `recordOutput`: the marker also keeps the user's own output. */
async function exportWrap(projectDir, recordOutput) {
  let fx;
  try {
    fx = await forceNextExport(projectDir, { recordOutput });
  } catch (e) {
    fx = { ok: false, file: "next.config", reason: e && e.message ? e.message : String(e) };
  }
  if (fx.ok) log(`[oxypages] ${fx.created ? `Created ${fx.file}` : `Set ${fx.file}`} to output: "export" for this build only (your repository is not changed).`);
  else log(`[oxypages] Warning: could not set ${fx.file} to a static export (${fx.reason}). Building with your config as it is.`);
  return fx;
}

/**
 * Automatic rendering for the Next.js preset (spec section 14). Runs the build the live
 * deployment suggests (auto.first), and the other one only when this build shows the
 * project needs it. Returns { outputDir, report, rendering, server } or throws a StageError.
 */
async function buildNextAuto(projectDir, { job, env, auto }) {
  const snap = await snapshotNextConfig(projectDir);
  // Cache Components can never be a static export, so such an app goes straight to the server
  // build: no wasted export, and the Next.js version check (runNextSsr) runs before anything is built.
  const exportHint = await configHintsExport(projectDir);
  const pick = firstBuildOf({ first: auto.first, exportHint, ccHint: !exportHint && (await cacheComponentsHint(projectDir)) });
  const first = pick.first;
  log(firstLine(pick));
  let builds = 0;

  const exportBuild = async () => {
    builds++;
    const fx = await exportWrap(projectDir, true);
    const tail = [];
    const code = job.preset.buildCommand ? await run(job.preset.buildCommand, { cwd: projectDir, env: { ...env, NODE_ENV: "production" }, label: "build", tail, tailMax: 400 }) : 0;
    return { ok: code === 0, wrapped: fx.ok, tail, userExport: (await userOutputOf(projectDir)) === "export" };
  };
  const staticResult = async (e) => {
    const needs = e.userExport ? null : await readServerNeeds(projectDir, ".next");
    const rec = renderingRecord({ mode: "static", needs, userExport: e.userExport, everServer: auto.everServer, builds });
    log(decisionLine(rec));
    const preset = job.preset.outputDir;
    return { outputDir: !preset || preset === ".next" ? await exportDir(projectDir) : preset, report: null, rendering: rec, server: false };
  };
  const exportFailure = (e) => {
    if (e.wrapped && serverFeatureFailure(e.tail)) {
      if (e.userExport) return new StageError(EXIT.serverFeatures, USER_EXPORT_SERVER_FEATURES);
      return null; // a server build can hold it
    }
    return new StageError(EXIT.build, "The build command failed.");
  };
  const serverBuild = async (exportFailed) => {
    builds++;
    // The export already showed a server is needed, so the server build is kept whatever the
    // counts say. Otherwise a build where nothing needs a server becomes a static export.
    const decide = async ({ marker, built }) => {
      if (exportFailed) return null;
      if (marker?.output === "export") return { static: true };
      if (marker?.cacheComponents) return null; // a static export refuses Cache Components
      if (!built || marker?.i18n) return null; // i18n can't be exported
      const needs = await readServerNeeds(projectDir, marker?.distDir || ".next");
      return needs.known && !needs.needsServer ? { static: true } : null;
    };
    return runNextSsr(projectDir, { job, env, run, log, decide });
  };
  const serverResult = async (s, exportFailed) => {
    if (!s.ok) throw new StageError(s.exit, s.message);
    const needs = await readServerNeeds(projectDir, await distDirOf(projectDir));
    const rec = renderingRecord({ mode: "server", needs, exportFailed, cacheComponents: s.report?.cache_components === true, everServer: auto.everServer, builds });
    log(decisionLine(rec));
    if (rec.first_server) log(FIRST_SERVER_LINE);
    return { outputDir: s.outputDir, report: { ...s.report, rendering: rec }, rendering: rec, server: true };
  };

  if (first === "export") {
    const e = await exportBuild();
    if (e.ok) {
      const needs = e.userExport ? null : await readServerNeeds(projectDir, ".next");
      if (!exportStillNeedsServer(needs, e.userExport)) return staticResult(e);
      // Next exports middleware and Pages Router API routes with only a warning, dropping them.
      log(switchLine("server", needs));
    } else {
      const err = exportFailure(e);
      if (err) throw err;
      log(switchLine("server", null));
    }
    const exportFailed = !e.ok;
    await snap.restore();
    return serverResult(await serverBuild(exportFailed), exportFailed);
  }

  const s = await serverBuild(false);
  if (!s.static) return serverResult(s, false);
  const userAsked = (await userOutputOf(projectDir)) === "export";
  if (!userAsked) log(switchLine("static", null));
  await snap.restore();
  const e = await exportBuild();
  if (e.ok) return staticResult(e);
  const err = exportFailure(e);
  if (err) throw err;
  // The server build found nothing that needs a server, yet the export stopped on a server
  // feature: no third build. Say what to do.
  throw new StageError(
    EXIT.serverFeatures,
    "OxyPages found nothing in this app that needs a server, but the static export stopped on the feature the lines above name. Remove it, or push again to retry; if it repeats, contact support.",
  );
}

/**
 * The job fields `--job-json` may set in local mode, nothing else (no repo, no limits, no cache).
 * String maps only; `ssr` keeps its adapter and an `auto.first` of "export" or "server".
 */
function localJobFields(raw) {
  const out = {};
  const strMap = (m) => (m && typeof m === "object" && !Array.isArray(m) ? Object.fromEntries(Object.entries(m).filter(([k, v]) => typeof k === "string" && typeof v === "string")) : null);
  if (raw?.environment === "production" || raw?.environment === "preview") out.environment = raw.environment;
  if (typeof raw?.rootDir === "string") out.rootDir = raw.rootDir;
  if (raw?.preset && typeof raw.preset === "object") out.preset = raw.preset;
  const buildEnv = strMap(raw?.buildEnv);
  if (buildEnv) out.buildEnv = buildEnv;
  const system = strMap(raw?.systemEnv?.system);
  const publicCopies = strMap(raw?.systemEnv?.publicCopies);
  if (system || publicCopies) out.systemEnv = { system: system ?? {}, publicCopies: publicCopies ?? {} };
  if (raw?.ssr?.adapter === "opennext") {
    const a = raw.ssr.auto;
    out.ssr = { adapter: "opennext", ...(a && typeof a === "object" ? { auto: { first: a.first === "server" ? "server" : "export", everServer: a.everServer === true } } : {}) };
  }
  return out;
}

// ---- main ---------------------------------------------------------------------------

async function main() {
  const startedAt = Date.now();
  const timings = {};
  let job;
  let repoDir;

  if (LOCAL && !USE_CHANNEL) {
    repoDir = path.resolve(args[1] ?? ".");
    const autoArg = args.includes("--auto");
    const ssr = args.includes("--ssr") || autoArg;
    const fallback = ssr
      ? { id: "nextjs", label: "Next.js", mode: "ssr", installCommand: "", buildCommand: "", outputDir: ".next", spa: false }
      : { id: "auto", label: "auto", mode: "static", installCommand: "", buildCommand: "npm run build", outputDir: "dist", spa: false };
    const preset = argOf("--preset-json") ? JSON.parse(argOf("--preset-json")) : fallback;
    job = { rootDir: argOf("--root-dir") ?? "", preset, buildEnv: {}, timeoutMs: 45 * 60 * 1000, environment: "preview" };
    if (ssr) job.ssr = { adapter: "opennext", ...(autoArg ? { auto: { first: "export", everServer: false } } : {}) };
    // --job-json <file> (2026-12-19, `npx oxypages build`): the fields a real job carries that the
    // flags cannot (the project's build variables, the OXY_* system variables, which build runs
    // first). Local mode only; the container always fetches its job from the channel.
    if (argOf("--job-json")) job = { ...job, ...localJobFields(JSON.parse(await readFile(argOf("--job-json"), "utf8"))) };
  } else {
    if (!LOCAL && (!PROJECT_ID || !BUILD_ID)) throw new StageError(EXIT.internal, "OXY_PROJECT_ID / OXY_BUILD_ID missing.");
    if (LOCAL) repoDir = path.resolve(args[1] ?? ".");
    const res = await channel("job");
    if (res.status !== 200 || !res.json) throw new StageError(EXIT.internal, `Could not fetch the job (${res.status}).`);
    job = res.json;
  }
  mask = makeMasker(Object.values(job.buildEnv ?? {}));
  const deadlineAt = startedAt + (job.timeoutMs ?? 15 * 60_000) - 20_000;
  const left = () => deadlineAt - Date.now();

  // Hard timeout: our own, a little before the Durable Object's.
  const deadline = setTimeout(() => {
    log("[oxypages] Time limit reached - stopping the build.");
    killAll("SIGTERM");
    setTimeout(() => killAll("SIGKILL"), 5000).unref();
    finishWith(EXIT.timeout);
  }, Math.max(30_000, (job.timeoutMs ?? 15 * 60_000) - 20_000));
  deadline.unref();
  process.on("SIGTERM", () => {
    log("[oxypages] Stop requested.");
    killAll("SIGTERM");
    setTimeout(() => finishWith(EXIT.internal), 3000).unref();
  });

  const baseEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME || "/home/builder",
    LANG: "C.UTF-8",
    CI: "1",
    // Opt every framework out of telemetry by default.
    NEXT_TELEMETRY_DISABLED: "1",
    ASTRO_TELEMETRY_DISABLED: "1",
    NUXT_TELEMETRY_DISABLED: "1",
    DO_NOT_TRACK: "1",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    // No "packageManager" pin -> the image's pnpm/yarn, never a fresh download
    // of the newest release (see the Dockerfile, 2026-12-14).
    COREPACK_DEFAULT_TO_LATEST: "0",
    COREPACK_HOME: process.env.COREPACK_HOME,
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE,
    OXY_BUILD: "1",
    OXY_ENVIRONMENT: job.environment,
  };
  for (const k of Object.keys(baseEnv)) if (baseEnv[k] === undefined) delete baseEnv[k];
  // System variables (src/jobs.ts systemEnv, computed by the Durable Object):
  // the public copies go UNDER the owner's variables (an owner's
  // NEXT_PUBLIC_OXY_URL wins, as on Vercel), the OXY_* set over them (the
  // owner cannot name OXY_* at all). Not secrets, so never masked.
  const sys = job.systemEnv ?? { system: {}, publicCopies: {} };
  const env = { ...baseEnv, ...sys.publicCopies, ...job.buildEnv, ...sys.system };

  // 1. clone (or, for a direct upload, download and unpack the source) ---------------------
  if (job.source && USE_CHANNEL) {
    const t0 = Date.now();
    repoDir = LOCAL ? await mkdtemp(path.join(CACHE_TMP, "oxy-src-")) : path.join(WORK, "repo");
    const got = await fetchSource(job.source, repoDir, LOCAL ? CACHE_TMP : WORK);
    try {
      await channel("cloned", {});
    } catch {
      /* nothing to forget: an upload has no GitHub token */
    }
    timings.clone_ms = Date.now() - t0;
    log(`[oxypages] Unpacked the uploaded project (${got.mb} MB) in ${ms(timings.clone_ms)}.`);
  } else if (!LOCAL) {
    const t0 = Date.now();
    repoDir = path.join(WORK, "repo");
    await mkdir(repoDir, { recursive: true });
    // No credentials here: the Worker adds the installation token to this
    // repo's git requests in flight (src/container.ts), until "cloned".
    const git = (a, tail) => run(`git -c core.hooksPath=/dev/null -c protocol.file.allow=never -c credential.helper= ${a}`, { cwd: repoDir, env: { ...baseEnv, GIT_TERMINAL_PROMPT: "0" }, label: "git", tail });
    let code = await git("init -q");
    if (code === 0) code = await git(`remote add origin ${JSON.stringify(job.repo.cloneUrl)}`);
    // GitHub sometimes refuses a clone for a moment (429 when two builds start together) or the network drops: wait
    // and try again (clone-retry.mjs), instead of failing a build that has nothing wrong with it.
    for (let failed = 0; code === 0; ) {
      const tail = [];
      code = await git(`fetch -q --depth 1 --no-tags origin ${job.repo.sha}`, tail);
      if (code === 0) break;
      const out = tail.join("\n");
      const planned = cloneRetryDelay(++failed, out);
      // never wait past the build's own time limit (keep a minute for the rest of the clone stage)
      const wait = planned === null ? null : Math.min(planned, left() - 60_000);
      if (wait === null || wait <= 0) break;
      if (wait >= 60_000) log(`[oxypages] GitHub asked us to wait before fetching this repository again (rate limited), not a problem with your project. Trying again in ${Math.round(wait / 60_000)} min.`);
      else log(`[oxypages] GitHub did not send the code this time (busy or a network error), not a problem with your project. Trying again in ${wait / 1000} s.`);
      await new Promise((r) => setTimeout(r, wait));
      code = 0;
    }
    if (code === 0) code = await git("checkout -q --detach FETCH_HEAD");
    try {
      await channel("cloned", {});
    } catch {
      /* the DO also forgets the token when the build ends */
    }
    if (code !== 0) throw new StageError(EXIT.clone, "Could not clone the repository at that commit.");
    timings.clone_ms = Date.now() - t0;
    log(`[oxypages] Cloned ${job.repo.sha.slice(0, 7)} in ${ms(timings.clone_ms)}.`);
  }

  // 2. root dir ---------------------------------------------------------------------
  const projectDir = await inside(repoDir, job.rootDir, EXIT.rootDir, "Root directory");
  // oxypages.json / vercel.json / netlify.toml (project-config.mjs): its build
  // settings override the project's Git & Build settings for this build.
  const projectConfig = await findConfig(projectDir);
  job.preset = applyBuildSettings(job.preset, projectConfig, log);

  // Node.js: the project's major (node-version.mjs), first on PATH for install and build.
  const nodes = installedNodes();
  const versions = Object.fromEntries(Object.entries(nodes).map(([m, n]) => [m, n.version]));
  const picked = pickNode(await nodeRequests(projectDir, job.preset), versions);
  for (const w of picked.warnings) log(`[oxypages] Warning: ${w}`);
  const why = { engines: "package.json engines.node", setting: "the project's Node.js setting", nvmrc: ".nvmrc", default: "the default" }[picked.source];
  log(`[oxypages] Node.js ${picked.version} (${why}${picked.requested ? ` "${picked.requested}"` : ""}).`);
  env.PATH = `${nodes[picked.major].binDir}${path.delimiter}${env.PATH ?? ""}`;
  if (picked.major === 20) log("[oxypages] Note: Node.js 20 reached end of life in April 2026. Consider moving to 22 or 24.");

  // 3. build cache restore + install ----------------------------------------------------
  const home = env.HOME;
  const cache = USE_CHANNEL
    ? await cacheRestore({ projectDir, repoDir, home, nodeMajor: picked.major, budgetMs: Math.min(5 * 60_000, Math.max(30_000, left() / 5)) })
    : null;
  // A plain HTML repo has no package.json: nothing to install (npm install would fail with ENOENT).
  const customInstall = (job.preset.installCommand || "").trim();
  const install = customInstall || (existsSync(path.join(projectDir, "package.json")) ? detectInstall(projectDir) : "");
  let t = Date.now();
  if (!install) {
    log("[oxypages] No package.json - skipping install.");
  } else {
    // The package manager itself first. A project that pins a version
    // ("packageManager": "pnpm@x") makes corepack download it on first use,
    // and that download is where Node's undici crashed (2026-12-14). Fetching
    // it in its own step means a crash there is retried on its own (up to 3
    // tries) and does not use up the install's retries. A non-network failure
    // is left for the install to report.
    const pm = /^\s*(pnpm|yarn)\b/.exec(install)?.[1];
    if (pm) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const pmTail = [];
        const c = await run(`${pm} --version`, { cwd: projectDir, env, label: "install", tail: pmTail });
        if (c === 0 || attempt === 3 || !TRANSIENT_INSTALL_RE.test(pmTail.join("\n"))) break;
        log(`[oxypages] Getting ${pm} failed on a network error or a Node.js crash, not on your project. Retrying.`);
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
    // The install: up to 2 retries when it dies on the network or inside Node.js.
    let tail = [];
    let code = await run(install, { cwd: projectDir, env, label: "install", tail });
    for (let retry = 1; retry <= 2 && code !== 0 && TRANSIENT_INSTALL_RE.test(tail.join("\n")); retry++) {
      log(`[oxypages] The install failed on a network error or a Node.js crash, not on your project. Retrying (${retry} of 2).`);
      await new Promise((r) => setTimeout(r, 3000 * retry));
      tail = [];
      code = await run(install, { cwd: projectDir, env, label: "install", tail });
    }
    if (code !== 0 && TRANSIENT_INSTALL_RE.test(tail.join("\n"))) {
      throw new StageError(EXIT.installNetwork, "Installing dependencies failed on a network error.");
    }
    if (code !== 0) throw new StageError(EXIT.install, "Installing dependencies failed.");
  }
  timings.install_ms = Date.now() - t;
  if (install) log(`[oxypages] Installed in ${ms(timings.install_ms)}.`);
  await cacheRestoreProject(cache, projectDir);

  // 4. build ------------------------------------------------------------------------
  // Next.js (server preset): no customer server code runs on OxyPages yet, so
  // it is built as a static export without the user changing anything
  // (next-export.mjs, 2026-12-09). The output folder follows.
  let outputDir = job.preset.outputDir;
  let nextExport = null;
  // Automatic rendering (next-auto.mjs, spec section 14): the job's ssr carries `auto` for
  // accounts with server rendering, and the build picks static or server.
  const auto = autoOf(job);
  // Server rendering decided by the project (next-ssr.mjs): a job with `ssr` and no `auto`
  // (an API from before automatic rendering).
  const nextSsr = !auto && job.preset.id === "nextjs" && job.preset.mode === "ssr" && job.ssr?.adapter === "opennext";
  // The Next.js (Static Export) preset on an account with automatic rendering (job.exportNext):
  // exported the way the Next.js preset is for everyone else, so it works without output: "export".
  const staticPreset = job.exportNext === true && job.preset.id === "nextjs-static";
  let ssrReport = null;
  /** Automatic rendering: the decision sent with the manifest (deployments.next_rendering). */
  let rendering = null;
  /** The output is a server-rendered build (next-ssr.mjs), explicit or automatic. */
  let serverBuilt = nextSsr;
  if (job.preset.id === "nextjs" && job.preset.mode === "ssr" && !nextSsr && !auto) {
    log("[oxypages] Next.js: building a static export. Server rendering isn't available on OxyPages yet, so API routes, server actions and middleware can't run.");
    try {
      nextExport = await forceNextExport(projectDir);
    } catch (e) {
      nextExport = { ok: false, file: "next.config", reason: e && e.message ? e.message : String(e) };
    }
    if (nextExport.ok) log(`[oxypages] ${nextExport.created ? `Created ${nextExport.file}` : `Set ${nextExport.file}`} to output: "export" for this build only (your repository is not changed).`);
    else log(`[oxypages] Warning: could not set ${nextExport.file} to a static export (${nextExport.reason}). Building with your config as it is.`);
  }
  if (staticPreset) nextExport = await exportWrap(projectDir, false);
  t = Date.now();
  const buildTail = [];
  if (auto) {
    const r = await buildNextAuto(projectDir, { job, env, auto });
    outputDir = r.outputDir;
    ssrReport = r.report;
    rendering = r.rendering;
    serverBuilt = r.server;
  } else if (nextSsr) {
    const r = await runNextSsr(projectDir, { job, env, run, log });
    ssrReport = r.report;
    if (!r.ok) throw new StageError(r.exit, r.message);
    outputDir = r.outputDir;
  } else if (job.preset.buildCommand && (await run(job.preset.buildCommand, { cwd: projectDir, env: { ...env, NODE_ENV: "production" }, label: "build", tail: buildTail, tailMax: 400 })) !== 0) {
    if (nextExport?.ok && serverFeatureFailure(buildTail)) {
      throw new StageError(
        EXIT.serverFeatures,
        staticPreset
          ? STATIC_PRESET_SERVER_FEATURES
          : "This Next.js app uses server features, and server-rendered Next.js isn't available on OxyPages yet. OxyPages built it as a static export, which can't include them. The lines above show which part needs a server (API routes, server actions, middleware, cookies or headers, or dynamic routes without generateStaticParams).",
      );
    }
    if (nextExport?.ok && !staticPreset) log("[oxypages] Note: OxyPages builds Next.js as a static export for now. If the error above mentions export or a server feature, that is why.");
    throw new StageError(EXIT.build, "The build command failed.");
  }
  timings.build_ms = Date.now() - t;
  log(`[oxypages] Built in ${ms(timings.build_ms)}.`);
  // A user-set output folder wins; otherwise the export's own folder.
  if (nextExport?.ok && (!outputDir || outputDir === ".next" || (staticPreset && outputDir === "out"))) outputDir = await exportDir(projectDir);

  // 5. manifest ---------------------------------------------------------------------
  t = Date.now();
  let outDir;
  try {
    outDir = await inside(projectDir, outputDir, EXIT.output, "Output directory");
  } catch (e) {
    throw new StageError(EXIT.output, e.message);
  }
  // Next.js stamps a random build ID into every page; swap it for one tied to
  // the client code so unchanged pages are not re-uploaded (stable-build-id.mjs).
  // Not for server rendering: there the build ID is compiled into the server code and keys the ISR store.
  if (String(job.preset.id).startsWith("nextjs") && !serverBuilt) {
    try {
      const r = await stabilizeNextBuildId(outDir);
      if (r.changed) log(`[oxypages] Next.js: set a build ID that only changes when your site's code changes (${r.files} files), so unchanged pages aren't uploaded again.`);
    } catch (e) {
      log(`[oxypages] Note: could not set a stable Next.js build ID (${e && e.message ? e.message : e}). Every page will upload as new.`);
    }
  }
  // The config file's redirects, headers, spa and notFound are applied by the
  // API at finalize, so it travels with the output (never served).
  // A server-rendered Next.js app does its own routing (next.config), so the file is not carried.
  if (projectConfig && serverBuilt) log(`[oxypages] Note: redirects, headers and site settings in ${projectConfig.name} aren't used for server-rendered Next.js. Set them in next.config instead.`);
  else if (projectConfig && (await carryConfigIntoOutput(projectConfig, outDir).catch(() => false))) log(`[oxypages] Using ${projectConfig.name} for redirects, headers and site settings.`);
  const { files, skippedLinks } = await manifestOf(outDir);
  if (files.length === 0) throw new StageError(EXIT.output, `The output directory "${outputDir}" is empty.`);
  for (const l of skippedLinks.slice(0, 20)) log(`[oxypages] Skipped symlink ${l}.`);
  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  timings.manifest_ms = Date.now() - t;
  log(`[oxypages] ${files.length} files, ${(totalBytes / 1024 / 1024).toFixed(2)} MB in ${outputDir}.`);

  if (!USE_CHANNEL) {
    const report = { ...timings, outputDir: path.relative(projectDir, outDir).split(path.sep).join("/") || ".", files: files.length, bytes: totalBytes, byExt: {}, largest: [] };
    for (const f of files) {
      const ext = path.extname(f.path).slice(1).toLowerCase() || "(none)";
      report.byExt[ext] = (report.byExt[ext] ?? 0) + 1;
    }
    report.largest = [...files].sort((a, b) => b.size - a.size).slice(0, 5).map((f) => ({ path: f.path, size: f.size }));
    if (ssrReport) report.ssr = ssrReport;
    if (rendering) report.rendering = rendering;
    if (argOf("--report")) await writeFile(argOf("--report"), JSON.stringify(report, null, 2));
    return EXIT.ok;
  }

  // The cache save runs alongside the upload; the build waits for both.
  const saving = cacheSave(cache, { projectDir, home, budgetMs: Math.min(5 * 60_000, left() - 60_000) });
  try {
    return await deploy(job, files, timings, rendering);
  } finally {
    await saving;
  }
}

async function deploy(job, files, timings, rendering = null) {
  // 6. manifest -> presigned uploads -> finalize ------------------------------------------
  let t = Date.now();
  const manifest = await channel("manifest", {
    environment: job.environment,
    files: files.map(({ path: p, size, sha256 }) => ({ path: p, size, sha256 })),
    // Automatic rendering: what was picked and why (the API records it on the deployment).
    ...(rendering ? { rendering } : {}),
  });
  if (manifest.status !== 200 || !manifest.json?.ok) {
    const why = manifest.json?.error ?? manifest.text.slice(0, 300);
    throw new StageError(manifest.status >= 500 ? EXIT.upload : EXIT.finalize, `OxyPages refused the deployment: ${why}`);
  }
  const m = manifest.json;
  for (const s of (m.skipped ?? []).slice(0, 20)) log(`[oxypages] ${s} isn't a file type OxyPages hosts - left out.`);
  if ((m.skipped ?? []).length > 20) log(`[oxypages] ...and ${m.skipped.length - 20} more files of unsupported types.`);
  log(`[oxypages] Uploading ${m.upload.length} files (${m.deduped ?? 0} unchanged files reused).`);
  const byPath = new Map(files.map((f) => [f.path.replace(/^\/+/, ""), f]));
  // Two lanes (2026-12-18): small files UPLOAD_PARALLEL at a time (8 made 440 files take about
  // 17 s), files over UPLOAD_BIG_BYTES on a narrow lane, since each upload holds its file in memory.
  const fileOf = (u) => {
    const f = byPath.get(u.path);
    if (!f) throw new StageError(EXIT.upload, `The upload list names ${u.path}, which is not in the output.`);
    return f;
  };
  const isBigUpload = (u) => (byPath.get(u.path)?.size ?? 0) > UPLOAD_BIG_BYTES;
  await Promise.all([
    mapLimit(m.upload.filter((u) => !isBigUpload(u)), UPLOAD_PARALLEL, async (u) => putWithRetry(u, fileOf(u).abs)),
    mapLimit(m.upload.filter(isBigUpload), UPLOAD_BIG_PARALLEL, async (u) => putWithRetry(u, fileOf(u).abs)),
  ]);
  timings.upload_ms = Date.now() - t;

  // Finalize runs in the background on the API (a big site takes minutes): the
  // coordinator waits up to a minute per call, then answers 202 with a poll
  // token and this loop asks again, for as long as the build may run (the
  // API keeps a result 30 minutes). A transient failure (retry: true) leaves
  // the deployment pending: finalize again, at most 3 tries (2026-12-16).
  const finStart = Date.now();
  let fin = await channel("finalize", { deployment_id: m.deployment_id });
  for (let attempt = 1; ; ) {
    let said = false;
    while (fin.status === 202 && fin.json?.pending && typeof fin.json.poll_token === "string" && Date.now() - finStart < 30 * 60_000) {
      if (!said) log(`[oxypages] Finishing the deployment (checking and publishing ${m.upload.length + (m.deduped ?? 0)} files)...`);
      said = true;
      fin = await channel("finalize/status", { poll_token: fin.json.poll_token });
    }
    if (fin.status >= 500 && fin.json?.retry === true && attempt < 3) {
      attempt++;
      await new Promise((r) => setTimeout(r, 5000 * attempt));
      fin = await channel("finalize", { deployment_id: m.deployment_id });
      continue;
    }
    break;
  }
  timings.finalize_ms = Date.now() - finStart;
  if (fin.status === 202) throw new StageError(EXIT.upload, "Finishing the deployment took too long to confirm. Check the project's deployments.");
  if (fin.status !== 200 || !fin.json?.ok) {
    const why = fin.json?.error ?? fin.text.slice(0, 300);
    throw new StageError(fin.status >= 500 ? EXIT.upload : EXIT.finalize, `OxyPages refused the deployment: ${why}`);
  }
  for (const w of (fin.json.warnings ?? []).slice(0, 20)) log(`[oxypages] Warning: ${w}`);
  log(`[oxypages] Deployment ${fin.json.deployment_number} is ${fin.json.environment === "production" ? "live" : "ready"}${fin.json.url ? ` at ${fin.json.url}` : ""}.`);
  log(`[oxypages] Timings: ${Object.entries(timings).map(([k, v]) => `${k.replace(/_ms$/, "")} ${ms(v)}`).join(", ")}.`);
  return EXIT.ok;
}

let finishing = false;
async function finishWith(code) {
  if (finishing) return;
  finishing = true;
  if (flushTimer) clearInterval(flushTimer);
  if (flushing) await flushing;
  await flush();
  process.exit(code);
}

main().then(
  (code) => finishWith(code),
  (e) => {
    if (e instanceof StageError) {
      log(`[oxypages] ${e.message}`);
      finishWith(e.code);
    } else {
      log(`[oxypages] Internal error: ${e && e.message ? e.message : String(e)}`);
      finishWith(EXIT.internal);
    }
  },
);
