// Next.js server rendering with OpenNext (specs/NEXTJS-SSR-2026-12.md, M2).
//
// Runs only when the job carries `ssr` (build.mjs). Every other Next.js build
// is still a static export (next-export.mjs), byte for byte as before.
//
//   checkNextVersion   the installed next against the pinned adapter's peer range
//   prepareSsrConfig   our open-next.config.ts + wrangler.jsonc under .oxypages/ssr-build/,
//                      the next.config server wrap, the adapter linked into node_modules
//   runOpenNextBuild   `opennextjs-cloudflare build` (it runs the project's build command)
//   bundleWorker       `wrangler deploy --dry-run --outfile` -> the upload's modules + meta.json,
//                      `wrangler check startup` -> startup_ms
//   splitOutput        files the edge serves, the ISR seed, the route table, the Worker
//   sizeReport         plain-English size / startup verdicts
//   runtimeFileWarnings  "reads files at runtime" from Next's traces and Turbopack markers
//
// Pure functions are unit-tested (test/next-ssr.test.ts); runNextSsr ties the file
// work together and is run for real on small apps (README "Server rendering").
//
// Nothing here downloads anything: the toolchain is in the image (/opt/oxy-ssr,
// Dockerfile), so the build egress caps are unaffected.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, cp, lstat, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { wrapNextConfig } from "./next-export.mjs";

// ---- constants ---------------------------------------------------------------------

/** Where the Dockerfile installs the pinned toolchain. OXY_SSR_ROOT overrides it (tests, --local). */
export const SSR_ROOT = process.env.OXY_SSR_ROOT || "/opt/oxy-ssr";
export const ADAPTER = "opennext";
/** v1 supports Next.js 16 and newer only (owner 2026-12-16), whatever older line the adapter also accepts. */
export const MIN_NEXT_MAJOR = 16;
export const COMPAT_DATE = "2026-12-01";
export const COMPAT_FLAGS = ["nodejs_compat", "global_fetch_strictly_public"];
/**
 * Workers limits on our paid account: 10 MiB compressed, 64 MiB raw, 1 s startup.
 * startupWarnMs is for the BUILD MACHINE's measurement, which is not Cloudflare's: M0
 * (2026-12-16) measured BookASquare at 104 ms here and 366 ms at upload, and Cloudflare
 * refused startups it reported at about 700 to 850 ms. The upload's own startup_time_ms
 * (API, finalize) is the real check; this only warns early.
 */
export const LIMITS = { gzipBytes: 10 * 1024 * 1024, rawBytes: 64 * 1024 * 1024, warnRatio: 0.7, startupWarnMs: 250, startupLimitMs: 1000 };
export const EXIT_SSR = { tooLarge: 20, unsupported: 21 };

export const BUILD_DIR = ".oxypages/ssr-build"; // our configs + scratch, never uploaded
export const OUT_DIR = ".oxypages/ssr-out"; // what is uploaded: files + .oxypages/ssr/**
export const SSR_PREFIX = ".oxypages/ssr"; // inside OUT_DIR: never served (spec 3.1)
export const SERVER_MARKER = ".oxypages-next-server.json";
export const NOT_FOUND_FILE = "__ssr_404.html";

const MiB = 1024 * 1024;
const mb = (n) => `${(n / MiB).toFixed(1)} MB`;

// ---- versions -------------------------------------------------------------------------

export function parseVersion(v) {
  const m = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v ?? ""));
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ?? null } : null;
}

/** -1 / 0 / 1. A prerelease sorts just below its release (16.6.0-canary.1 < 16.6.0, > 16.5.2). */
export function compareVersions(a, b) {
  for (const k of ["major", "minor", "patch"]) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  if (a.pre === b.pre) return 0;
  if (a.pre === null) return 1;
  if (b.pre === null) return -1;
  return a.pre < b.pre ? -1 : 1;
}

function partial(s) {
  // "16", "16.4", "16.4.x", "16.4.5" -> { v, parts }
  const m = /^v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-([0-9A-Za-z.-]+))?$/.exec(s);
  if (!m) return null;
  const num = (x) => (x === undefined || x === "x" || x === "*" ? null : +x);
  const major = +m[1];
  const minor = num(m[2]);
  const patch = minor === null ? null : num(m[3]);
  return { major, minor, patch, pre: m[4] ?? null };
}

function comparatorTest(v, c) {
  if (c === "*" || c === "x" || c === "") return true;
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(c);
  if (!m) return false;
  const op = m[1] ?? "=";
  const p = partial(m[2]);
  if (!p) return false;
  const lo = { major: p.major, minor: p.minor ?? 0, patch: p.patch ?? 0, pre: p.pre };
  const cmp = compareVersions(v, lo);
  switch (op) {
    case ">=":
      return cmp >= 0;
    case ">":
      return cmp > 0;
    case "<":
      return cmp < 0;
    case "<=":
      return cmp <= 0;
    case "^": {
      if (cmp < 0) return false;
      if (p.major > 0 || p.minor === null) return v.major === p.major;
      if (p.minor > 0 || p.patch === null) return v.major === 0 && v.minor === p.minor;
      return v.major === 0 && v.minor === 0 && v.patch === p.patch;
    }
    case "~":
      if (cmp < 0) return false;
      return p.minor === null ? v.major === p.major : v.major === p.major && v.minor === p.minor;
    default:
      if (p.minor === null) return v.major === p.major;
      if (p.patch === null) return v.major === p.major && v.minor === p.minor;
      return cmp === 0;
  }
}

/** npm range check for the shapes peer ranges use (>=, <, ^, ~, x, ||, spaces). */
export function satisfies(version, range) {
  const v = parseVersion(version);
  if (!v || typeof range !== "string") return false;
  return range.split("||").some((set) => {
    const comps = set.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split(/\s+/).filter(Boolean);
    return comps.length === 0 || comps.every((c) => comparatorTest(v, c));
  });
}

/** The lowest ">=X.Y.Z" of the range with X >= minMajor, as "X.Y.Z" (the number the message names). */
export function floorFor(range, minMajor = MIN_NEXT_MAJOR) {
  let best = null;
  for (const m of String(range ?? "").matchAll(/>=\s*v?(\d+\.\d+\.\d+)/g)) {
    const v = parseVersion(m[1]);
    if (!v || v.major < minMajor) continue;
    if (!best || compareVersions(v, best) < 0) best = v;
  }
  return best ? `${best.major}.${best.minor}.${best.patch}` : `${minMajor}.0.0`;
}

/**
 * Is this Next.js version one the pinned adapter serves (and v1 supports)?
 * Numbers come from the installed packages, never typed in (spec 2.2).
 */
export function checkNextVersion({ nextVersion, peerRange, minMajor = MIN_NEXT_MAJOR }) {
  const floor = floorFor(peerRange, minMajor);
  const v = parseVersion(nextVersion);
  if (!v) {
    return { ok: false, floor, message: "Server rendering on OxyPages needs Next.js to be installed, and the build could not find it. Check that next is in package.json dependencies." };
  }
  if (v.major >= minMajor && satisfies(nextVersion, peerRange)) return { ok: true, floor };
  return {
    ok: false,
    floor,
    message: `Server rendering on OxyPages needs Next.js ${floor} or newer. This project uses Next.js ${nextVersion}. Update next in package.json, or pick the Next.js (Static Export) preset under Git & Build.`,
  };
}

// ---- generated config -----------------------------------------------------------------

/**
 * The next.config merge for server rendering (rewriteNextConfigWith): the
 * user's config with output "export" removed, images unoptimised unless a
 * custom loader is set (no image service in v1), and the facts later steps
 * need written to the marker file.
 */
/** Largest maxPostponedStateSize whose 5x inflate limit Workers' zlib accepts (128 MB, measured 19 Dec 2026). */
export const MAX_POSTPONED_STATE_BYTES = 25 * 1024 * 1024;

export const WRAP_SERVER = `async function __oxypagesServer(__oxyUser, ...__oxyArgs) {
  const __oxyCfg = await (typeof __oxyUser === "function" ? __oxyUser(...__oxyArgs) : __oxyUser);
  const __oxyO = __oxyCfg && typeof __oxyCfg === "object" ? { ...__oxyCfg } : {};
  const __oxyImg = __oxyO.images && typeof __oxyO.images === "object" ? __oxyO.images : {};
  const __oxyCustom = Boolean((__oxyImg.loader && __oxyImg.loader !== "default") || __oxyImg.loaderFile);
  const __oxyExp = __oxyO.experimental && typeof __oxyO.experimental === "object" ? __oxyO.experimental : {};
  try {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(${JSON.stringify(SERVER_MARKER)}, JSON.stringify({
      output: typeof __oxyO.output === "string" ? __oxyO.output : null,
      distDir: typeof __oxyO.distDir === "string" ? __oxyO.distDir : null,
      basePath: typeof __oxyO.basePath === "string" && __oxyO.basePath ? __oxyO.basePath : null,
      i18n: Boolean(__oxyO.i18n),
      trailingSlash: Boolean(__oxyO.trailingSlash),
      cacheComponents: Boolean(__oxyO.cacheComponents || __oxyExp.cacheComponents || __oxyExp.ppr || __oxyExp.dynamicIO),
      customImageLoader: __oxyCustom,
    }));
  } catch {}
  if (__oxyO.output === "export") delete __oxyO.output;
  // Cache Components resume: Next inflates the postponed state's "use cache" data with
  // maxOutputLength = 5 x maxPostponedStateSize (default 100 MB, so 500 MB). Workers' zlib refuses
  // anything over 128 MB (ERR_OUT_OF_RANGE), Next then drops every build-time cached value and
  // renders them again, so the shell and the streamed data disagree (React #418; QA 19 Dec 2026).
  // 25 MB keeps the inflate limit at 125 MB; a bigger or missing setting is capped to it.
  const __oxyPpsMax = ${MAX_POSTPONED_STATE_BYTES};
  const __oxyPpsRaw = __oxyExp.maxPostponedStateSize;
  const __oxyPpsUnits = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4, pb: 1024 ** 5 };
  const __oxyPpsM = typeof __oxyPpsRaw === "string" ? /^\\s*(\\d+(?:\\.\\d+)?)\\s*([kmgtp]?b)?\\s*$/i.exec(__oxyPpsRaw) : null;
  const __oxyPps = typeof __oxyPpsRaw === "number" ? __oxyPpsRaw : __oxyPpsM ? Number(__oxyPpsM[1]) * __oxyPpsUnits[(__oxyPpsM[2] || "b").toLowerCase()] : Infinity;
  const __oxyExpOut = __oxyPps > 0 && __oxyPps <= __oxyPpsMax ? __oxyExp : { ...__oxyExp, maxPostponedStateSize: __oxyPpsMax };
  return { ...__oxyO, experimental: __oxyExpOut, images: __oxyCustom ? __oxyImg : { ...__oxyImg, unoptimized: true } };
}`;

/**
 * `regenerate: false` (Cache Components, see planRoutes): a queue that sends nothing, so a stale
 * page the script serves never asks the store for a background render (those renders fail for
 * Cache Components and each one is a paid call).
 */
export function openNextConfigSource({ ssrRoot = SSR_ROOT, enableCacheInterception = true, buildCommand = "", regenerate = true } = {}) {
  const cache = (f) => JSON.stringify(path.posix.join(ssrRoot.split(path.sep).join("/"), "oxy-cache", f));
  const lines = [
    "// Written by OxyPages for this build only (specs/NEXTJS-SSR-2026-12.md 2.3).",
    'import { defineCloudflareConfig } from "@opennextjs/cloudflare";',
    `import incrementalCache from ${cache("incremental-cache.mjs")};`,
    `import tagCache from ${cache("tag-cache.mjs")};`,
    regenerate ? `import queue from ${cache("queue.mjs")};` : 'const queue = { name: "oxy-queue-off", async send() {} };',
    `const config = defineCloudflareConfig({ incrementalCache, tagCache, queue, enableCacheInterception: ${enableCacheInterception ? "true" : "false"} });`,
  ];
  if (buildCommand && buildCommand.trim()) lines.push(`config.buildCommand = ${JSON.stringify(buildCommand.trim())};`);
  lines.push("export default config;", "");
  return lines.join("\n");
}

/** Used ONLY by the OpenNext build check and the dry-run bundle, never to deploy. Paths are relative to BUILD_DIR. */
export function wranglerConfigSource({ compatibilityDate = COMPAT_DATE, flags = COMPAT_FLAGS } = {}) {
  return (
    JSON.stringify(
      {
        name: "oxy-ssr-build",
        main: "../../.open-next/worker.js",
        compatibility_date: compatibilityDate,
        compatibility_flags: flags,
        assets: { directory: "../../.open-next/assets", binding: "ASSETS" },
      },
      null,
      2,
    ) + "\n"
  );
}

/** Strips // and /* *\/ comments and trailing commas from JSONC, outside strings. */
export function parseJsonc(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i === -1) break;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/**
 * Binding names a repository's own wrangler config declares (they are not
 * used: File Storage and Database are connected under Settings instead).
 */
export function wranglerBindings(fileName, text) {
  const names = [];
  if (fileName.endsWith(".toml")) {
    let section = "";
    for (const line of text.split(/\r?\n/)) {
      const s = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/.exec(line);
      if (s) {
        section = s[1];
        continue;
      }
      if (!section || section === "assets" || section.startsWith("env.") || section === "observability" || section === "build") continue;
      const kv = /^\s*(binding|name)\s*=\s*"([^"]+)"/.exec(line);
      if (kv && (kv[1] === "binding" || section.startsWith("durable_objects"))) names.push(kv[2]);
    }
    return [...new Set(names)];
  }
  let cfg;
  try {
    cfg = parseJsonc(text);
  } catch {
    return [];
  }
  const lists = ["kv_namespaces", "r2_buckets", "d1_databases", "services", "queues.producers", "vectorize", "hyperdrive", "analytics_engine_datasets", "ai", "images", "browser"];
  for (const key of lists) {
    const v = key.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), cfg);
    const arr = Array.isArray(v) ? v : v && typeof v === "object" ? [v] : [];
    for (const b of arr) if (b && typeof b.binding === "string") names.push(b.binding);
  }
  for (const b of cfg?.durable_objects?.bindings ?? []) if (b && typeof b.name === "string") names.push(b.name);
  return [...new Set(names)];
}

// ---- size and startup ------------------------------------------------------------------

/** esbuild metafile -> the biggest packages (node_modules/<pkg> or the project) by bytes in the output. */
export function topPackages(metafile, n = 5) {
  const byPkg = new Map();
  for (const out of Object.values(metafile?.outputs ?? {})) {
    for (const [input, info] of Object.entries(out?.inputs ?? {})) {
      const bytes = typeof info?.bytesInOutput === "number" ? info.bytesInOutput : 0;
      if (!bytes) continue;
      const parts = input.split("/");
      const i = parts.lastIndexOf("node_modules");
      let name = "your app's code";
      if (i !== -1 && parts[i + 1]) name = parts[i + 1].startsWith("@") && parts[i + 2] ? `${parts[i + 1]}/${parts[i + 2]}` : parts[i + 1];
      byPkg.set(name, (byPkg.get(name) ?? 0) + bytes);
    }
  }
  return [...byPkg.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([name, bytes]) => ({ name, bytes }));
}

/**
 * The size verdict (spec 2.7). level: "ok" | "warn" | "fail"; message is
 * customer-facing (plain English, no dashes as punctuation).
 */
export function sizeReport({ rawBytes, gzipBytes, top = [] }, limits = LIMITS) {
  const list = top.length ? ` The biggest parts are: ${top.map((t) => `${t.name} (${mb(t.bytes)})`).join(", ")}.` : "";
  const advice = " Move tools that only run in the browser out of server files, or import them only where they are used.";
  if (gzipBytes > limits.gzipBytes) {
    return { level: "fail", message: `Your app's server code is ${mb(gzipBytes)} compressed, more than the ${Math.round(limits.gzipBytes / MiB)} MB a server-rendered app can be.${list}${advice}` };
  }
  if (rawBytes > limits.rawBytes) {
    return { level: "fail", message: `Your app's server code is ${mb(rawBytes)} before compression, more than the ${Math.round(limits.rawBytes / MiB)} MB a server-rendered app can be.${list}${advice}` };
  }
  if (gzipBytes > limits.gzipBytes * limits.warnRatio) {
    return { level: "warn", message: `Your app's server code is ${mb(gzipBytes)} compressed, close to the ${Math.round(limits.gzipBytes / MiB)} MB a server-rendered app can be.${list}${advice}` };
  }
  return { level: "ok", message: `Server code: ${mb(rawBytes)}, ${mb(gzipBytes)} compressed.` };
}

/** Startup verdict: a warning only (Cloudflare itself refuses an upload over its limit, error 10021; the API maps that). */
export function startupReport(ms, limits = LIMITS) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return { level: "unknown", message: "Startup time could not be measured for this build." };
  const s = (ms / 1000).toFixed(1);
  if (ms > limits.startupWarnMs) {
    return {
      level: "warn",
      message: `Your app's server code takes ${s} s to start on the build machine, and it can take several times longer on OxyPages servers. Over ${limits.startupLimitMs / 1000} s there it can't be published. Large packages imported at the top of server files are the usual cause.`,
    };
  }
  return { level: "ok", message: `Startup: ${Math.round(ms)} ms (measured on the build machine).` };
}

/** Active (non-idle) time of a V8 CPU profile, in ms. */
export function profileActiveMs(profile) {
  const nodes = new Map((profile?.nodes ?? []).map((n) => [n.id, n]));
  const samples = profile?.samples ?? [];
  const deltas = profile?.timeDeltas ?? [];
  let active = 0;
  for (let i = 0; i < samples.length; i++) {
    const name = nodes.get(samples[i])?.callFrame?.functionName;
    if (name !== "(idle)" && name !== "(program)") active += deltas[i] ?? 0;
  }
  return active / 1000;
}

// ---- "reads files at runtime" (spec 2.8) ------------------------------------------------

const IGNORED_TRACE_ROOTS = ["node_modules/", ".next/", "public/", ".open-next/", ".oxypages/"];
const IGNORED_TRACE_FILES = /^(package\.json|next\.config\.[cm]?[jt]s|tsconfig\.json|jsconfig\.json|\.env.*|middleware\.[jt]s|proxy\.[jt]s|instrumentation\.[jt]s)$/;

/** Project files (relative, posix) that Next traced as needed at runtime, outside code and build output. */
export function tracedProjectFiles(traces, projectDir) {
  const out = new Set();
  const root = path.resolve(projectDir);
  for (const t of traces) {
    const base = path.dirname(t.file);
    for (const f of t.files ?? []) {
      const abs = path.resolve(base, f);
      if (abs !== root && !abs.startsWith(root + path.sep)) continue;
      const rel = path.relative(root, abs).split(path.sep).join("/");
      if (IGNORED_TRACE_ROOTS.some((r) => rel.startsWith(r)) || rel.includes("/node_modules/")) continue;
      if (IGNORED_TRACE_FILES.test(rel)) continue;
      // Compiled code is never "reading files": it is bundled.
      if (/\.(m?[jt]sx?|cjs|cts|map|json)$/.test(rel) && rel.startsWith("src/")) continue;
      out.add(rel);
    }
  }
  return [...out].sort();
}

/** "content/blog/a.md" -> "content/blog"; a top-level file -> itself. At most two folder levels. */
export function folderOf(rel) {
  const parts = rel.split("/");
  if (parts.length === 1) return rel;
  return parts.slice(0, Math.min(2, parts.length - 1)).join("/");
}

const FS_CALL = /\b(readFileSync|readdirSync|readFile|readdir|statSync|existsSync|opendirSync|createReadStream)\s*\(/;
const CWD_USE = /process\.cwd\(\)|__dirname|import\.meta\.dirname|import\.meta\.url/;
const MODULE_MARKER = /"\[project\]\/([^"\s]+?) \[(?:app-rsc|app-ssr|app-route|ssr|api|middleware|edge-[a-z-]+|[a-z-]+)\][^"]*"/g;

/**
 * Turbopack server chunks name each module ("[project]/src/lib/blog.ts [app-rsc] (ecmascript)").
 * Returns project modules (not node_modules) whose code calls fs together with process.cwd() / __dirname.
 */
export function fsReadingModules(chunkText) {
  const marks = [...chunkText.matchAll(MODULE_MARKER)].map((m) => ({ file: m[1], at: m.index }));
  const found = new Set();
  for (let i = 0; i < marks.length; i++) {
    const { file, at } = marks[i];
    if (file.startsWith("node_modules/") || file.includes("/node_modules/")) continue;
    const end = i + 1 < marks.length ? marks[i + 1].at : chunkText.length;
    const code = chunkText.slice(at, end);
    if (FS_CALL.test(code) && CWD_USE.test(code)) found.add(file);
  }
  return [...found].sort();
}

/**
 * The same check on a server chunk's source map (production Turbopack chunks
 * do not keep the module names inline; their .js.map files list each source
 * with its content, as plain or sectioned maps). Returns project-relative paths,
 * mapped exactly as project-code.json maps them (projectPathOfSource): library
 * sources (a package's own "webpack://pdf.js/..." map) and build output are skipped.
 */
export function fsReadingSourcesFromMap(map, mapDir, projectDir, exists = existsSync) {
  const found = new Set();
  const parts = Array.isArray(map?.sections) ? map.sections.map((s) => s?.map).filter(Boolean) : [map];
  for (const m of parts) {
    const sources = Array.isArray(m?.sources) ? m.sources : [];
    const contents = Array.isArray(m?.sourcesContent) ? m.sourcesContent : [];
    for (let i = 0; i < sources.length; i++) {
      const code = contents[i];
      if (typeof code !== "string" || !FS_CALL.test(code) || !CWD_USE.test(code)) continue;
      const rel = projectPathOfSource(sources[i], mapDir, projectDir, exists);
      if (rel) found.add(rel);
    }
  }
  return [...found].sort();
}

// ---- the project's own server code, for the API's code gate (spec 3.2 step 4, M7) -------------

/** project-code.json caps: never the 13-24 MB bundle, only the customer's own modules. */
/** totalBytes: the file as JSON, under the API's 8 MB cap for one build file (escapes and UTF-8 included). */
export const PROJECT_CODE_LIMITS = { files: 400, fileChars: 512 * 1024, totalBytes: 6 * 1024 * 1024 };
export const PROJECT_CODE_FILE = "project-code.json";

const SKIP_PROJECT_ROOTS = ["node_modules/", ".next/", ".open-next/", ".oxypages/"];

/** Source-map sources are URLs: "app/%28content%29/page.tsx" is app/(content)/page.tsx. */
function decodeSource(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * A source-map source -> project-relative posix path, or null (framework, runtime, outside the project).
 * Turbopack's "[project]/" sources are the project's by definition. Any other source (webpack://,
 * relative, file://) can come from a library's own source map that the bundler carried along
 * (pdfjs-dist lists "webpack://pdf.js/src/display/node_utils.js"), so it counts only when that file
 * really is in the project (`exists`, the file system by default).
 */
export function projectPathOfSource(src, mapDir, projectDir, exists = existsSync) {
  const s = String(src ?? "");
  if (!s || s.includes("node_modules") || /^\[(?!project\])[^\]]+\]/.test(s.replace(/^turbopack:\/\/\//, ""))) return null;
  const root = path.resolve(projectDir);
  const proj = /^(?:turbopack:\/\/\/)?\[project\]\/(.+)$/.exec(s);
  let abs;
  if (proj) abs = path.join(root, decodeSource(proj[1]));
  else {
    const web = /^webpack:\/\/[^/]*\/(.+)$/.exec(s);
    if (web) abs = path.join(root, decodeSource(web[1]));
    else if (/^[a-z]+:/i.test(s) && !s.startsWith("file://")) return null;
    else abs = path.resolve(mapDir, decodeSource(s.replace(/^file:\/\//, "")));
  }
  if (abs === root || !abs.startsWith(root + path.sep)) return null;
  const rel = path.relative(root, abs).split(path.sep).join("/");
  if (SKIP_PROJECT_ROOTS.some((r) => rel.startsWith(r))) return null;
  if (!proj && !exists(abs)) return null;
  return rel;
}

/** Project sources (path -> code) of one server chunk's source map, plain or sectioned. */
export function projectSourcesFromMap(map, mapDir, projectDir, out = new Map(), exists = existsSync) {
  const parts = Array.isArray(map?.sections) ? map.sections.map((s) => s?.map).filter(Boolean) : [map];
  for (const m of parts) {
    const sources = Array.isArray(m?.sources) ? m.sources : [];
    const contents = Array.isArray(m?.sourcesContent) ? m.sourcesContent : [];
    for (let i = 0; i < sources.length; i++) {
      const code = contents[i];
      if (typeof code !== "string" || code.length === 0) continue;
      const rel = projectPathOfSource(sources[i], mapDir, projectDir, exists);
      if (rel && !out.has(rel)) out.set(rel, code);
    }
  }
  return out;
}

/** Project modules of a chunk that keeps Turbopack's inline markers (no source map): the code after each marker. */
export function projectSourcesFromChunk(chunkText, out = new Map()) {
  const marks = [...chunkText.matchAll(MODULE_MARKER)].map((m) => ({ file: m[1], at: m.index }));
  for (let i = 0; i < marks.length; i++) {
    const { file, at } = marks[i];
    if (file.includes("node_modules/") || SKIP_PROJECT_ROOTS.some((r) => file.startsWith(r))) continue;
    const end = i + 1 < marks.length ? marks[i + 1].at : chunkText.length;
    if (!out.has(file)) out.set(file, chunkText.slice(at, end));
  }
  return out;
}

/** Pure: the project-code.json body within PROJECT_CODE_LIMITS (shorter files first, so more of them fit). */
export function projectCodeFile(sources, limits = PROJECT_CODE_LIMITS) {
  const all = [...sources.entries()].sort((a, b) => a[1].length - b[1].length || (a[0] < b[0] ? -1 : 1));
  const files = [];
  let total = 0;
  let truncated = false;
  for (const [p, code] of all) {
    if (files.length >= limits.files) {
      truncated = true;
      break;
    }
    const text = code.length > limits.fileChars ? code.slice(0, limits.fileChars) : code;
    if (text.length < code.length) truncated = true;
    const bytes = Buffer.byteLength(JSON.stringify(p)) + Buffer.byteLength(JSON.stringify(text)) + 20;
    if (total + bytes > limits.totalBytes) {
      truncated = true;
      break;
    }
    files.push({ path: p, code: text });
    total += bytes;
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { v: 1, files, truncated, total: sources.size };
}

/** The plain string literals of some code (no template parts), for runtimeFileWarnings. */
export function stringLiterals(code) {
  const out = [];
  for (const m of String(code ?? "").matchAll(/"([^"\\\n]{1,200})"|'([^'\\\n]{1,200})'|`([^`\\$\n]{1,200})`/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** Does a string literal name folder `f` (itself, a path inside it, or a folder above it)? */
function namesFolder(literal, f) {
  const l = literal.trim().replace(/^(?:\.\/|\/)+/, "").replace(/\/+$/, "");
  return l.length > 0 && (l === f || l.startsWith(f + "/") || f.startsWith(l + "/"));
}

const andList = (xs) => (xs.length === 1 ? xs[0] : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/**
 * One customer-facing warning per folder (spec 2.8), naming only the modules whose code names that
 * folder (a string literal such as "content/blog", or "content" in path.join(cwd, "content", x)).
 * `sources`: module path -> code (collectRuntimeFileSignals). A folder no module names says "Your
 * server code"; a module that names no traced folder gets its own warning.
 */
export function runtimeFileWarnings({ tracedFiles = [], modules = [], sources = new Map() }) {
  const folders = [...new Set(tracedFiles.map(folderOf))].sort();
  const tail =
    "while the site runs. Server code on OxyPages can't read your project's files after the build, so those reads find nothing (pages built ahead of time are fine). Import the content in code, or move it to File Storage or a Database.";
  const literals = new Map(modules.map((m) => [m, stringLiterals(sources.get(m) ?? "")]));
  const linked = new Set();
  const out = [];
  for (const f of folders) {
    const own = modules.filter((m) => literals.get(m).some((l) => namesFolder(l, f)));
    for (const m of own) linked.add(m);
    out.push(`${own.length ? andList(own) : "Your server code"} reads files from ${f} ${tail}`);
  }
  for (const m of modules) if (!linked.has(m)) out.push(`${m} reads project files ${tail}`);
  return out;
}

// ---- route table (spec 3.3) ---------------------------------------------------------------

/**
 * Conservative regex safety check for patterns the edge will run: length,
 * backreferences, and a quantified group that itself contains a quantifier
 * (nested quantifiers, the catastrophic-backtracking shape). One nested shape
 * is allowed because every iteration starts with a literal "/" that the inner
 * parts cannot match: (?:\/x+)* - what Next compiles ":path*" into.
 */
export function regexIsSafe(src) {
  if (typeof src !== "string" || src.length === 0 || src.length > 512) return false;
  if (/\\[1-9]|\\k</.test(src)) return false;
  try {
    new RegExp(src);
  } catch {
    return false;
  }
  const isQuant = (i) => src[i] === "*" || src[i] === "+" || (src[i] === "{" && /^\{\d*,\}/.test(src.slice(i)));
  const stack = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "[") {
      for (i++; i < src.length && src[i] !== "]"; i++) if (src[i] === "\\") i++;
      continue;
    }
    if (c === "(") stack.push({ start: i, quant: false });
    else if (c === ")") {
      const g = stack.pop();
      if (!g) return false;
      const quantified = isQuant(i + 1);
      if (quantified && g.quant) {
        const body = src.slice(g.start + 1, i).replace(/^\?(?::|=|!|<=|<!)/, "");
        // Every iteration must start with "/" and nothing inside may match "/" (so iterations
        // cannot overlap): no "." wildcard, no \\S \\D \\W, only negated classes that exclude "/".
        const classes = body.match(/\[[^\]]*\]/g) ?? [];
        const sepLed =
          body.startsWith("\\/") &&
          !/(^|[^\\])\./.test(body) &&
          !/\\[SDW]/.test(body) &&
          classes.every((k) => k.startsWith("[^") && k.includes("/"));
        if (!sepLed) return false;
      }
      if ((g.quant || quantified) && stack.length) stack[stack.length - 1].quant = true;
    } else if (isQuant(i) && stack.length) {
      stack[stack.length - 1].quant = true;
    }
  }
  return stack.length === 0;
}

const MAX_MATCHERS = 50;
const MAX_DYN = 500;

/** Middleware / proxy matchers from Next's manifests -> { re, any } or null when there is none. */
export function middlewareMatchers({ middlewareManifest, functionsConfig }) {
  const matchers = [];
  let present = false;
  for (const m of Object.values(middlewareManifest?.middleware ?? {})) {
    present = true;
    matchers.push(...(m?.matchers ?? []));
  }
  const fn = functionsConfig?.functions?.["/_middleware"];
  if (fn) {
    present = true;
    matchers.push(...(fn.matchers ?? []));
  }
  if (!present) return null;
  if (matchers.length === 0 || matchers.length > MAX_MATCHERS) return { re: [], any: true };
  let any = false;
  const re = [];
  for (const m of matchers) {
    if ((m?.has && m.has.length) || (m?.missing && m.missing.length) || !regexIsSafe(m?.regexp)) any = true;
    else re.push(m.regexp);
  }
  return any ? { re: [], any: true } : { re, any: false };
}

/** "/route-cache/APP_PAGE/<hash>/$/isr/alpha" -> "/isr/alpha"; "/$/index" -> "/"; older "/isr" keys -> "/isr". */
export function routeOfCacheKey(key) {
  const m = /\/\$\/(.*)$/.exec(key);
  const p = m ? m[1] : key.startsWith("/route-cache/") ? null : key.replace(/^\/+/, "");
  if (p === null) return null;
  return p === "index" ? "/" : `/${p}`;
}

/** Next's own path for a page in .next/server/app ("/" -> "index"). */
export function appFileBase(route) {
  return route === "/" ? "index" : route.replace(/^\/+/, "");
}

/** Where the edge finds a prerendered page's files in the output ("/" -> index.html). */
export function servedName(route, ext) {
  return route === "/" ? `index${ext}` : `${route.replace(/^\/+/, "")}${ext}`;
}

export const ISR_PATH_HASH = (p) => createHash("sha256").update(p).digest("hex");

const DROP_HEADERS = new Set(["x-next-cache-tags", "x-nextjs-postponed", "content-length", "set-cookie"]);

function headerSet(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    const key = k.toLowerCase();
    if (DROP_HEADERS.has(key) || typeof v !== "string") continue;
    out[key] = v;
  }
  return out;
}

const STATIC_ROUTE_EXT = /\.(ico|png|jpe?g|gif|webp|avif|svg|xml|txt|json|webmanifest|html?|css|js|pdf)$/i;

/**
 * Builds the route table and the list of files to place, from Next's manifests
 * plus a reader for .next/server/app/<name>.meta. Pure apart from `readMeta`.
 *
 * Returns { table, place: [{ from, to }], seed: [...], counts }.
 *  - place: files the edge serves (from = path under .next, to = path in the output)
 *  - seed: ISR pages (edge-ready html/rsc + meta under .oxypages/ssr/isr/p/)
 */
const MAX_CFG_RULES = 200;
const MAX_CFG_PAIRS = 50;
const CFG_TYPES = new Set(["header", "cookie", "query", "host"]);

/**
 * next.config headers() for the edge (2026-12-18): routes-manifest.json `headers`, in order, as
 * [{ re, h: [[key, value]], has?, mi?, w? }] (edge/src/lib/ssr-cfg-headers.ts evaluates them per request
 * with Next's semantics). `w: 1` = only the script can apply it: a header name or value uses a matched
 * param (Next substitutes `:name`; unnamed groups are `:0`, `:1`...), or a condition's value regex is not
 * safe to run at the edge. Such a rule keeps its path regex and a superset of its conditions (has without
 * values, no missing) so the edge sends every request it could apply to to the script.
 * Returns null when the rules cannot be handed to the edge at all (a path regex that is not safe, or past
 * the caps): the edge then keeps the older behaviour (cfgHeaders).
 */
export function edgeHeaderRules(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  if (list.length > MAX_CFG_RULES) return null;
  const out = [];
  for (const rule of list) {
    if (!rule || !regexIsSafe(rule.regex) || !Array.isArray(rule.headers) || rule.headers.length > MAX_CFG_PAIRS) return null;
    const conds = (xs) => (Array.isArray(xs) ? xs : []).filter((c) => c && CFG_TYPES.has(c.type));
    const has = conds(rule.has);
    const missing = conds(rule.missing);
    if (has.length !== (rule.has ?? []).length || missing.length !== (rule.missing ?? []).length) return null;
    const names = new Set();
    for (const m of String(rule.source ?? "").matchAll(/:([A-Za-z0-9_]+)/g)) names.add(m[1]);
    for (let i = 0; i < 10; i++) names.add(String(i));
    for (const c of [...has, ...missing]) {
      if (typeof c.value !== "string") names.add(c.key);
      else for (const m of c.value.matchAll(/\(\?<([A-Za-z_][A-Za-z0-9_]*)>/g)) names.add(m[1]);
    }
    const usesParam = (s) => [...names].some((n) => String(s).includes(`:${n}`));
    const h = rule.headers.map((x) => [String(x.key), String(x.value)]);
    const condSafe = (c) => typeof c.value !== "string" || regexIsSafe(`^${c.value}$`);
    const w = h.some(([k, v]) => usesParam(k) || usesParam(v)) || ![...has, ...missing].every(condSafe);
    const cond = (c, withValue) => ({ t: c.type, k: typeof c.key === "string" ? c.key : "", ...(withValue && typeof c.value === "string" ? { v: c.value } : {}) });
    const entry = { re: rule.regex, h };
    if (w) {
      if (has.length) entry.has = has.map((c) => cond(c, false));
      entry.w = 1;
    } else {
      if (has.length) entry.has = has.map((c) => cond(c, true));
      if (missing.length) entry.mi = missing.map((c) => cond(c, true));
    }
    out.push(entry);
  }
  return out;
}

export function planRoutes({ buildId, prerender, routesManifest, middleware, hasAppFile, readMeta, config, hasPublicFile, cacheComponents = false, hasPagesFile = () => false }) {
  const hs = [];
  const hsIndex = new Map();
  const addHs = (h) => {
    const key = JSON.stringify(Object.entries(h).sort());
    if (!hsIndex.has(key)) {
      hsIndex.set(key, hs.length);
      hs.push(h);
    }
    return hsIndex.get(key);
  };
  const basePath = routesManifest?.basePath || config?.basePath || "";
  const i18n = Boolean(routesManifest?.i18n || config?.i18n);
  const workerOnly = Boolean(basePath) || i18n;
  const redirects = (routesManifest?.redirects ?? []).filter((r) => !r.internal);
  const rewrites = routesManifest?.rewrites ?? {};
  const rewriteList = Array.isArray(rewrites) ? rewrites : [...(rewrites.beforeFiles ?? []), ...(rewrites.afterFiles ?? []), ...(rewrites.fallback ?? [])];
  const beforeFiles = Array.isArray(rewrites) ? [] : rewrites.beforeFiles ?? [];
  // The edge applies next.config headers itself when it can (cfgH); only otherwise are they baked into
  // prerendered pages' header sets (older behaviour, conditions ignored).
  const cfgH = edgeHeaderRules(routesManifest?.headers ?? []);
  const headerRules = cfgH ? [] : (routesManifest?.headers ?? []).filter((h) => regexIsSafe(h.regex));
  const testAll = (rules, p) => rules.some((r) => regexIsSafe(r.regex) && new RegExp(r.regex).test(p)) || rules.some((r) => !regexIsSafe(r.regex));
  const mwMatches = (p) => Boolean(middleware && (middleware.any || middleware.re.some((re) => new RegExp(re).test(p))));

  const routes = {};
  const place = [];
  const seed = [];
  const counts = { static: 0, isr: 0, worker: 0, dynamic: 0, middleware: 0 };
  // Cache Components: a page that would refresh on a schedule is never ISR here. Its background
  // render fails in the script (D23, 18 Dec 2026: "Worker's code had hung", then "This promise was
  // created by a request that has since ended"), and a render on request would be the same static
  // render (Next renders a prerendered page that has no cached copy as a prerender). So the page is
  // served as built, like a static one, until the next deploy. `keep`: routes whose raw cache entry
  // is still seeded, so the script answers them from the cache (segment prefetches, RSC) too.
  let frozen = 0;
  const keep = new Set();

  for (const [route, r] of Object.entries(prerender?.routes ?? {})) {
    if (route === "/_not-found" || route === "/_global-error" || route === "/_error" || route === "/404" || route === "/500") continue;
    if (workerOnly) continue;
    const base = appFileBase(route);
    const meta = readMeta(base) ?? {};
    const status = typeof meta.status === "number" ? meta.status : typeof r.initialStatus === "number" ? r.initialStatus : 200;
    const headers = { ...(r.initialHeaders ?? {}), ...(meta.headers ?? {}) };
    for (const rule of headerRules) if (new RegExp(rule.regex).test(route)) for (const h of rule.headers ?? []) headers[String(h.key).toLowerCase()] = String(h.value);
    const tags = String(headers["x-next-cache-tags"] ?? "").split(",").filter(Boolean);
    const rv0 = typeof r.initialRevalidateSeconds === "number" ? r.initialRevalidateSeconds : false;
    const rv = cacheComponents ? false : rv0;
    if (rv0 !== false && rv === false) {
      frozen++;
      keep.add(route);
    }
    const isRouteHandler = r.routeType === "route" || (!hasAppFile(`${base}.html`) && hasAppFile(`${base}.body`));
    const mw = mwMatches(route);
    if (mw) counts.middleware++;
    const w = mw || Boolean(meta.postponed) || testAll(redirects, route) || testAll(beforeFiles, route);
    const entry = { h: null, r: null, hs: addHs(headerSet(headers)), s: status, rv };
    if (w) entry.w = 1;

    if (isRouteHandler) {
      // A prerendered route handler (favicon.ico, sitemap.xml, robots.txt, og images).
      // Served as a file when its name is a file type the edge hosts; otherwise the Worker answers.
      if (rv !== false || !STATIC_ROUTE_EXT.test(route) || !hasAppFile(`${base}.body`)) {
        entry.w = 1;
        counts.worker++;
      } else {
        const to = route.replace(/^\/+/, "");
        if (!hasPublicFile(to)) place.push({ from: `${base}.body`, to });
        entry.h = to;
        counts.static++;
      }
      routes[route] = entry;
      continue;
    }
    // Pages Router (getStaticProps): its page is in .next/server/pages, with the JSON that client
    // navigation reads at dataRoute (/_next/data/<build>/<page>.json). Both are served as files when
    // the page never refreshes; otherwise the Worker answers (QA 19 Dec 2026: every one ran the Worker).
    const dataRoute = typeof r.dataRoute === "string" && r.dataRoute.startsWith("/_next/data/") && r.dataRoute.endsWith(".json") ? r.dataRoute : null;
    if (dataRoute && !hasAppFile(`${base}.html`)) {
      if (rv === false && !w && hasPagesFile(`${base}.html`) && hasPagesFile(`${base}.json`)) {
        entry.h = servedName(route, ".html");
        place.push({ from: `${base}.html`, to: entry.h, root: "pages" });
        place.push({ from: `${base}.json`, to: dataRoute.replace(/^\/+/, ""), root: "pages" });
        counts.static++;
      } else {
        entry.w = 1;
        counts.worker++;
      }
      routes[route] = entry;
      continue;
    }
    if (!hasAppFile(`${base}.html`)) {
      entry.w = 1;
      counts.worker++;
      routes[route] = entry;
      continue;
    }
    const hasRsc = hasAppFile(`${base}.rsc`);
    if (rv === false && w) {
      // The Worker answers (middleware, a redirect, a postponed PPR shell): no file needed.
      counts.worker++;
    } else if (rv === false) {
      entry.h = servedName(route, ".html");
      entry.r = hasRsc ? servedName(route, ".rsc") : null;
      place.push({ from: `${base}.html`, to: entry.h });
      if (hasRsc) place.push({ from: `${base}.rsc`, to: entry.r });
      counts.static++;
    } else {
      // ISR: no file in the output; the edge reads isr/<build>/p/<k>.html|.rsc from the store
      // (the seed below is copied there at finalize, spec 3.2 step 8).
      const key = ISR_PATH_HASH(route);
      entry.k = key;
      entry.rsc = hasRsc;
      seed.push({
        key,
        path: route,
        from: base,
        rsc: hasRsc,
        meta: { path: route, revalidate: rv, expire: typeof r.initialExpireSeconds === "number" ? r.initialExpireSeconds : null, status, headers: headerSet(headers), tags, src: r.srcRoute ?? route },
      });
      if (w) counts.worker++;
      else counts.isr++;
    }
    routes[route] = entry;
  }

  // Pages that exist but were not prerendered (force-dynamic, route handlers, server-only):
  // the edge needs to know they exist so an unknown path can be a 404 at the edge.
  for (const s of routesManifest?.staticRoutes ?? []) {
    if (workerOnly || routes[s.page] || s.page === "/_not-found" || s.page === "/_global-error") continue;
    routes[s.page] = { h: null, r: null, hs: addHs({}), s: 200, rv: false, w: 1 };
    counts.worker++;
  }

  const dyn = [];
  let catchAllAtRoot = false;
  for (const d of routesManifest?.dynamicRoutes ?? []) {
    if (/^\/\[\[?\.\.\./.test(d.page)) catchAllAtRoot = true;
    const p = prerender?.dynamicRoutes?.[d.page];
    let isr = null;
    if (p) {
      const listed = Object.values(prerender.routes ?? {}).filter((x) => x.srcRoute === d.page && typeof x.initialRevalidateSeconds === "number");
      // A route whose pages are all generated on request (generateStaticParams returns []) has no listed
      // page to read the interval from, and Next 16.5 writes no fallbackRevalidate: 0 means "unknown".
      // The edge reads only `params`; each stored page carries its own interval (BAS 2026-12-18: such
      // routes were left out, so every view of a kept page ran the Worker).
      const rv = listed.length ? Math.min(...listed.map((x) => x.initialRevalidateSeconds)) : typeof p.fallbackRevalidate === "number" ? p.fallbackRevalidate : 0;
      if (p.fallback !== undefined) isr = { rv, params: p.fallback === false ? "listed" : "all" };
      // Cache Components: no stored copy of pages generated on request (see `frozen`). A "listed"
      // route keeps its entry: the edge only uses it to answer unknown params 404.
      if (cacheComponents && isr?.params === "all") isr = null;
    }
    if (regexIsSafe(d.regex)) dyn.push({ re: d.regex, page: d.page, isr, mw: Boolean(middleware) });
    else catchAllAtRoot = true; // a route the edge cannot test: never answer 404 at the edge
    counts.dynamic++;
  }
  const tooManyDyn = dyn.length > MAX_DYN;

  const edge404 =
    !workerOnly &&
    !middleware &&
    redirects.length === 0 &&
    rewriteList.length === 0 &&
    !catchAllAtRoot &&
    !tooManyDyn;

  const table = {
    v: 1,
    build: buildId,
    middleware: middleware ?? null,
    edge404,
    notFound: null,
    trailingSlash: Boolean(config?.trailingSlash),
    // next.config headers() exist: the edge has header sets only for prerendered paths, so pages
    // generated on demand (dynamic ISR routes) are then answered by the Worker (spec section 12).
    cfgHeaders: (routesManifest?.headers ?? []).length > 0,
    // next.config headers() rules the edge applies (null = it cannot; then cfgHeaders decides as before).
    ...(cfgH && cfgH.length ? { cfgH } : {}),
    basePath: basePath || null,
    i18n,
    workerOnly,
    hs,
    dyn: tooManyDyn ? [] : dyn.map(({ re, isr }) => ({ re, isr })),
    routes,
  };
  return { table, place, seed, counts, frozen, keep };
}

// ---- multipart Worker bundle ---------------------------------------------------------------

const MODULE_TYPES = {
  "application/javascript+module": "esm",
  "application/wasm": "wasm",
  "text/plain": "text",
  "application/octet-stream": "data",
};

/**
 * Parses `wrangler deploy --dry-run --outfile` (the exact multipart upload) into
 * { metadata, modules: [{ name, type, bytes: Buffer }] }. Source maps are dropped.
 */
export async function parseWorkerBundle(buf) {
  const firstLine = buf.indexOf(10);
  const boundary = buf.subarray(2, firstLine).toString("utf8").trim();
  const form = await new Response(buf, { headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` } }).formData();
  let metadata = null;
  const modules = [];
  for (const [name, value] of form.entries()) {
    if (name === "metadata") {
      metadata = JSON.parse(typeof value === "string" ? value : await value.text());
      continue;
    }
    if (typeof value === "string") continue;
    const ctype = (value.type || "").split(";")[0].trim();
    if (ctype === "application/source-map") continue;
    const type = MODULE_TYPES[ctype];
    if (!type) throw new Error(`unexpected module type ${ctype} for ${name}`);
    // Wrangler names some extra modules "./<hash>-yoga.wasm" (next/og). Module names are paths from the
    // worker root, and the API refuses "." segments, so drop the leading "./" (the import still resolves).
    modules.push({ name: name.replace(/^(?:\.\/)+/, ""), type, bytes: Buffer.from(await value.arrayBuffer()) });
  }
  if (metadata && typeof metadata.main_module === "string") metadata.main_module = metadata.main_module.replace(/^(?:\.\/)+/, "");
  return { metadata, modules };
}

/** What Cloudflare measures: raw = all modules, gzip = one gzip of them together (wrangler's own method). */
export function bundleSizes(modules) {
  const all = Buffer.concat(modules.map((m) => m.bytes));
  return { raw_bytes: all.length, gzip_bytes: gzipSync(all).length };
}

// ---- file work ------------------------------------------------------------------------------

function sh(cmd, argv, { cwd, env, log, tail }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const onData = (b) => {
      for (const l of b.toString("utf8").split(/\r?\n/)) {
        if (!l.trim()) continue;
        if (log) log(l.length > 4000 ? l.slice(0, 4000) + " [line truncated]" : l);
        if (tail) {
          tail.push(l.slice(0, 1000));
          if (tail.length > 200) tail.shift();
        }
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", (e) => {
      if (log) log(`could not start ${cmd}: ${e.message}`);
      resolve(127);
    });
  });
}

async function readJson(p) {
  try {
    return JSON.parse(await readFile(p, "utf8"));
  } catch {
    return null;
  }
}

/** The installed next version, resolved the way Node would from the project. */
export function installedNextVersion(projectDir) {
  try {
    const req = createRequire(path.join(projectDir, "package.json"));
    return req("next/package.json").version ?? null;
  } catch {
    return null;
  }
}

export async function adapterInfo(ssrRoot = SSR_ROOT) {
  const pkg = await readJson(path.join(ssrRoot, "node_modules", "@opennextjs", "cloudflare", "package.json"));
  const wrangler = await readJson(path.join(ssrRoot, "node_modules", "wrangler", "package.json"));
  if (!pkg) return null;
  return { version: pkg.version, peerRange: pkg.peerDependencies?.next ?? "", wrangler: wrangler?.version ?? null };
}

/**
 * Writes our configs, wraps next.config, links the adapter into the project.
 * Returns { notes: string[] } (log lines). Throws a plain Error on a broken image.
 */
export async function prepareSsrConfig(projectDir, { ssrRoot = SSR_ROOT, buildCommand = "", enableCacheInterception = true, regenerate = true } = {}) {
  const notes = [];
  const buildDir = path.join(projectDir, BUILD_DIR);
  await rm(path.join(projectDir, ".oxypages", "ssr-out"), { recursive: true, force: true });
  await mkdir(buildDir, { recursive: true });
  await writeFile(path.join(buildDir, "open-next.config.ts"), openNextConfigSource({ ssrRoot, enableCacheInterception, buildCommand, regenerate }));
  await writeFile(path.join(buildDir, "wrangler.jsonc"), wranglerConfigSource());

  // The repository's own OpenNext / wrangler config is not used.
  for (const f of ["open-next.config.ts", "open-next.config.js", "open-next.config.mjs"]) {
    if (existsSync(path.join(projectDir, f))) notes.push(`Your ${f} is not used: OxyPages builds server rendering with its own settings.`);
  }
  for (const f of ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]) {
    const p = path.join(projectDir, f);
    if (!existsSync(p)) continue;
    const names = wranglerBindings(f, await readFile(p, "utf8").catch(() => ""));
    notes.push(
      names.length
        ? `Your ${f} is not used, so its bindings ${names.join(", ")} are not connected. Connect File Storage and Databases under the project's Settings instead.`
        : `Your ${f} is not used: OxyPages builds server rendering with its own settings.`,
    );
  }

  // Our adapter, linked in for this build only (the clone is throwaway; the repository is never changed).
  const ours = path.join(ssrRoot, "node_modules", "@opennextjs", "cloudflare");
  if (!existsSync(path.join(ours, "package.json"))) throw new Error(`the server-rendering toolchain is missing (${ours})`);
  const scope = path.join(projectDir, "node_modules", "@opennextjs");
  await mkdir(scope, { recursive: true });
  const link = path.join(scope, "cloudflare");
  const existing = await lstat(link).catch(() => null);
  if (existing) {
    const theirs = await readJson(path.join(link, "package.json"));
    const mine = await readJson(path.join(ours, "package.json"));
    if (theirs && mine && theirs.version !== mine.version) notes.push(`Using @opennextjs/cloudflare ${mine.version} (OxyPages' tested version) instead of your project's ${theirs.version}.`);
    await rename(link, path.join(scope, `.cloudflare-project-${Date.now()}`)).catch(() => rm(link, { recursive: true, force: true }));
  }
  await symlink(ours, link, "dir");

  const wrap = await wrapNextConfig(projectDir, WRAP_SERVER, "__oxypagesServer");
  if (wrap.ok) notes.push(`${wrap.created ? `Created ${wrap.file}` : `Set ${wrap.file}`} for server rendering for this build only (your repository is not changed). next/image is served unoptimised.`);
  else notes.push(`Warning: could not adjust ${wrap.file} (${wrap.reason}). Building with your config as it is.`);
  return { notes, wrap };
}

/** The marker the wrapped next.config wrote while Next loaded it (null when it did not run). */
export async function readServerMarker(projectDir) {
  return readJson(path.join(projectDir, SERVER_MARKER));
}

async function walkFiles(dir, base = dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) await walkFiles(abs, base, out);
    else if (e.isFile()) out.push(path.relative(base, abs).split(path.sep).join("/"));
  }
  return out;
}

/** Signals for runtimeFileWarnings from a built project (.next/server). */
export async function collectRuntimeFileSignals(projectDir) {
  const server = path.join(projectDir, ".next", "server");
  const files = await walkFiles(server);
  const traces = [];
  for (const rel of files.filter((f) => f.endsWith(".nft.json"))) {
    const j = await readJson(path.join(server, rel));
    if (j && Array.isArray(j.files)) traces.push({ file: path.join(server, rel), files: j.files });
  }
  const modules = new Set();
  /** The project's own server modules (path -> source), for project-code.json. */
  const sources = new Map();
  const inline = [];
  for (const rel of files.filter((f) => f.startsWith("chunks/") && (f.endsWith(".js") || f.endsWith(".js.map")))) {
    const st = await stat(path.join(server, rel)).catch(() => null);
    if (!st || st.size > 20 * MiB) continue;
    const text = await readFile(path.join(server, rel), "utf8").catch(() => "");
    if (rel.endsWith(".map")) {
      let map = null;
      try {
        map = JSON.parse(text);
      } catch {
        continue;
      }
      for (const m of fsReadingSourcesFromMap(map, path.dirname(path.join(server, rel)), projectDir)) modules.add(m);
      projectSourcesFromMap(map, path.dirname(path.join(server, rel)), projectDir, sources);
    } else if (text.includes("[project]/")) {
      for (const m of fsReadingModules(text)) modules.add(m);
      inline.push(text);
    }
  }
  // Inline markers only fill in modules no source map had.
  for (const text of inline) projectSourcesFromChunk(text, sources);
  return { tracedFiles: tracedProjectFiles(traces, projectDir), modules: [...modules].sort(), sources };
}

/**
 * `wrangler deploy --dry-run --outfile` + `wrangler check startup`, then the
 * modules written to <out>/.oxypages/ssr/worker/ with meta.json.
 */
export async function bundleWorker(projectDir, outDir, { ssrRoot = SSR_ROOT, env, log, nextVersion, adapterVersion, buildId }) {
  const buildDir = path.join(projectDir, BUILD_DIR);
  const bundleFile = path.join(buildDir, "worker.bundle");
  const wrangler = path.join(ssrRoot, "node_modules", ".bin", "wrangler");
  const wenv = { ...env, WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_LOG: "warn", CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "" };
  for (const k of Object.keys(wenv)) if (wenv[k] === "") delete wenv[k];
  const tail = [];
  const code = await sh(wrangler, ["deploy", "--dry-run", "-c", path.join(buildDir, "wrangler.jsonc"), "--outfile", bundleFile], { cwd: projectDir, env: wenv, log: null, tail });
  if (code !== 0 || !existsSync(bundleFile)) {
    for (const l of tail.slice(-30)) log(l);
    throw new Error("bundling the server code failed");
  }
  const { metadata, modules } = await parseWorkerBundle(await readFile(bundleFile));
  if (!metadata?.main_module || !modules.some((m) => m.name === metadata.main_module)) throw new Error("the server bundle has no main module");

  let startupMs = null;
  const profileFile = path.join(buildDir, "startup.cpuprofile");
  const stail = [];
  const scode = await sh(wrangler, ["check", "startup", "--worker", bundleFile, "--outfile", profileFile], { cwd: projectDir, env: wenv, log: null, tail: stail });
  if (scode === 0) {
    const prof = await readJson(profileFile);
    if (prof) startupMs = Math.round(profileActiveMs(prof));
    else {
      const m = /Active:\s*([\d.]+)\s*ms/.exec(stail.join("\n"));
      if (m) startupMs = Math.round(Number(m[1]));
    }
  } else {
    log("[oxypages] Note: the startup time could not be measured on the build machine.");
  }

  const workerDir = path.join(outDir, SSR_PREFIX, "worker");
  await mkdir(workerDir, { recursive: true });
  for (const m of modules) {
    const to = path.join(workerDir, m.name);
    if (!to.startsWith(workerDir + path.sep)) throw new Error(`module name ${m.name} escapes the worker folder`);
    await mkdir(path.dirname(to), { recursive: true });
    await writeFile(to, m.bytes);
  }
  const sizes = bundleSizes(modules);
  const meta = {
    main: metadata.main_module,
    modules: modules.map((m) => ({ name: m.name, type: m.type, bytes: m.bytes.length })),
    compatibility_date: metadata.compatibility_date ?? COMPAT_DATE,
    compatibility_flags: metadata.compatibility_flags ?? COMPAT_FLAGS,
    next_version: nextVersion,
    adapter: ADAPTER,
    adapter_version: adapterVersion,
    build_id: buildId,
    ...sizes,
    startup_ms: startupMs,
  };
  await writeFile(path.join(workerDir, "meta.json"), JSON.stringify(meta, null, 2));
  return meta;
}

/**
 * The OpenNext output -> <outDir>: files the edge serves, the ISR seed, the
 * route table, the 404 page and the preview secret (spec 2.6).
 */
export async function splitOutput(projectDir, outDir, { middleware, config, cacheComponents = false }) {
  const open = path.join(projectDir, ".open-next");
  const next = path.join(projectDir, ".next");
  const appDir = path.join(next, "server", "app");
  const ssrDir = path.join(outDir, SSR_PREFIX);
  await mkdir(ssrDir, { recursive: true });

  // 1. Static assets (public/ + _next/static). OpenNext's own _headers / BUILD_ID and
  //    the static-assets cache are not used.
  const assets = path.join(open, "assets");
  const dropped = new Set(["_headers", "_redirects", "BUILD_ID"]);
  const userDropped = [];
  for (const f of ["_headers", "_redirects"]) if (existsSync(path.join(projectDir, "public", f))) userDropped.push(`public/${f}`);
  await cp(assets, outDir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(assets, src).split(path.sep).join("/");
      return !(dropped.has(rel) || rel === "cdn-cgi" || rel.startsWith("cdn-cgi/"));
    },
  });
  const publicFiles = new Set(await walkFiles(outDir));

  // 2. Route table + prerendered pages.
  const buildId = (await readFile(path.join(next, "BUILD_ID"), "utf8")).trim();
  const prerender = (await readJson(path.join(next, "prerender-manifest.json"))) ?? { routes: {}, dynamicRoutes: {} };
  const routesManifest = (await readJson(path.join(next, "routes-manifest.json"))) ?? {};
  const appFiles = new Set(await walkFiles(appDir));
  const pagesDir = path.join(next, "server", "pages");
  const pagesFiles = new Set(existsSync(pagesDir) ? await walkFiles(pagesDir) : []);
  const metaCache = new Map();
  const plan = planRoutes({
    buildId,
    prerender,
    routesManifest,
    middleware,
    config,
    cacheComponents,
    hasAppFile: (f) => appFiles.has(f),
    hasPagesFile: (f) => pagesFiles.has(f),
    hasPublicFile: (f) => publicFiles.has(f),
    readMeta: (base) => {
      if (!metaCache.has(base)) {
        let m = null;
        if (appFiles.has(`${base}.meta`)) {
          try {
            m = JSON.parse(readFileSync(path.join(appDir, `${base}.meta`), "utf8")); // tiny; planRoutes reads synchronously
          } catch {
            m = null;
          }
        }
        metaCache.set(base, m);
      }
      return metaCache.get(base);
    },
  });
  for (const { from, to, root } of plan.place) {
    const dest = path.join(outDir, to);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(path.join(root === "pages" ? pagesDir : appDir, from), dest);
  }

  // 3. The not-found page, served by the edge for unknown paths when edge404 allows.
  for (const c of [path.join(appDir, "_not-found.html"), path.join(next, "server", "pages", "404.html")]) {
    if (existsSync(c)) {
      await copyFile(c, path.join(outDir, NOT_FOUND_FILE));
      plan.table.notFound = NOT_FOUND_FILE;
      break;
    }
  }

  // 4. ISR seed: edge-ready pages (p/) and every raw cache entry (e/) for the store.
  const isrDir = path.join(ssrDir, "isr");
  for (const s of plan.seed) {
    await mkdir(path.join(isrDir, "p"), { recursive: true });
    await copyFile(path.join(appDir, `${s.from}.html`), path.join(isrDir, "p", `${s.key}.html`));
    if (s.rsc) await copyFile(path.join(appDir, `${s.from}.rsc`), path.join(isrDir, "p", `${s.key}.rsc`));
    await writeFile(path.join(isrDir, "p", `${s.key}.json`), JSON.stringify(s.meta));
  }
  const entries = [];
  const cacheRoot = path.join(open, "cache");
  for (const rel of await walkFiles(cacheRoot)) {
    let type;
    let key;
    if (rel.startsWith(`__fetch/${buildId}/`)) {
      type = "fetch";
      key = rel.slice(`__fetch/${buildId}/`.length);
    } else if (rel.startsWith(`${buildId}/`) && rel.endsWith(".cache")) {
      type = "cache";
      key = "/" + rel.slice(`${buildId}/`.length, -".cache".length);
      // Pages the edge serves as files (revalidate false) need no store entry; the
      // Worker re-renders one if it is ever asked (middleware). Keys are route-scoped
      // in Next 16.5 ("/route-cache/APP_PAGE/<hash>/$/<path>").
      const route = routeOfCacheKey(key);
      const entry = route === null ? undefined : plan.table.routes[route];
      if (entry && entry.rv === false && !entry.w && !plan.keep.has(route)) continue;
    } else continue;
    const id = createHash("sha256").update(`${type}:${key}`).digest("hex");
    await mkdir(path.join(isrDir, "e"), { recursive: true });
    await copyFile(path.join(cacheRoot, rel), path.join(isrDir, "e", `${id}.cache`));
    entries.push({ id, type, key });
  }
  await writeFile(
    path.join(isrDir, "index.json"),
    JSON.stringify({ v: 1, build: buildId, pages: plan.seed.map((s) => ({ key: s.key, ...s.meta })), entries }, null, 0),
  );

  // 5. Route table + the preview secret (moved to private storage by the API at finalize).
  await writeFile(path.join(ssrDir, "routes.json"), JSON.stringify(plan.table));
  if (prerender.preview?.previewModeId) await writeFile(path.join(ssrDir, "secret.json"), JSON.stringify({ previewModeId: prerender.preview.previewModeId }));
  return { buildId, counts: plan.counts, frozen: plan.frozen, table: plan.table, seedPages: plan.seed.length, cacheEntries: entries.length, userDropped };
}


/**
 * The whole SSR build for one project. `run(cmd, opts)` is build.mjs's runner
 * (masked, streamed logs). Returns { ok: true, outputDir, report } or
 * { ok: false, exit, message, report }.
 *
 * `decide` (automatic rendering, next-auto.mjs): called once the build has run, with
 * { marker, built }. Answering { static: true } stops here, before any bundling, and
 * runNextSsr returns { ok: false, static: true, report }: build.mjs then builds a static
 * export instead. Without `decide` (an explicit server job) nothing changes.
 */
export async function runNextSsr(projectDir, { job, env, run, log, ssrRoot = SSR_ROOT, decide = null }) {
  const report = { adapter: ADAPTER, warnings: [] };
  const warn = (m) => {
    report.warnings.push(m);
    log(`[oxypages] Warning: ${m}`);
  };

  // Versions first: nothing is built for a version the adapter does not serve.
  const adapter = await adapterInfo(ssrRoot);
  if (!adapter) return { ok: false, exit: 1, message: "The server-rendering toolchain is missing from the build image.", report };
  const nextVersion = installedNextVersion(projectDir);
  report.next_version = nextVersion;
  report.adapter_version = adapter.version;
  if (job.ssr?.version && !satisfies(adapter.version, `~${job.ssr.version.replace(/\.x$/, "")}`)) {
    log(`[oxypages] Note: this build uses @opennextjs/cloudflare ${adapter.version} (the job asked for ${job.ssr.version}).`);
  }
  const v = checkNextVersion({ nextVersion, peerRange: adapter.peerRange });
  if (!v.ok) return { ok: false, exit: EXIT_SSR.unsupported, message: v.message, report };
  log(`[oxypages] Next.js ${nextVersion}: building for server rendering with @opennextjs/cloudflare ${adapter.version}.`);

  // Config: ours, plus the next.config wrap. OpenNext's cache interception does not
  // work with Cache Components (PPR), nor do background renders (planRoutes), and the
  // config must be written before Next loads the user's config, so a textual hint
  // decides it (2.3); the marker the wrapped config writes confirms it after the build.
  const hint = await cacheComponentsHint(projectDir);
  const prep = await prepareSsrConfig(projectDir, { ssrRoot, buildCommand: job.preset?.buildCommand ?? "", enableCacheInterception: !hint, regenerate: !hint });
  for (const n of prep.notes) log(`[oxypages] ${n}`);

  // Build: OpenNext runs the project's build command, then bundles.
  const cli = path.join(ssrRoot, "node_modules", ".bin", "opennextjs-cloudflare");
  const tail = [];
  const t0 = Date.now();
  const code = await run(`${JSON.stringify(cli)} build --openNextConfigPath ${BUILD_DIR}/open-next.config.ts --config ${BUILD_DIR}/wrangler.jsonc`, {
    cwd: projectDir,
    env: { ...env, NODE_ENV: "production", SKIP_WRANGLER_CONFIG_CHECK: "yes" },
    label: "build",
    tail,
    tailMax: 400,
  });
  report.build_ms = Date.now() - t0;
  const marker = await readServerMarker(projectDir);
  if (decide) {
    const d = await decide({ marker, built: code === 0 });
    if (d && d.static) return { ok: false, static: true, report };
  }
  if (code !== 0) {
    const text = tail.join("\n");
    const adapterStage = /OpenNext\s+.\s+Generating bundle/.test(text) || /Generating bundle/.test(text);
    if (adapterStage) return { ok: false, exit: EXIT_SSR.unsupported, message: "Next.js built, but preparing it for server rendering failed. The lines above show why. If it names a package, that package may not work on OxyPages servers yet.", report };
    return { ok: false, exit: 13, message: "The build command failed.", report };
  }
  // The marker is what Next actually loaded; the text hint only when the wrap did not run.
  const cacheComponents = marker ? Boolean(marker.cacheComponents) : hint;
  if (cacheComponents) report.cache_components = true;
  if (marker?.customImageLoader) log("[oxypages] next/image uses your custom loader.");

  // Middleware / proxy matchers (route table).
  const middleware = middlewareMatchers({
    middlewareManifest: await readJson(path.join(projectDir, ".next", "server", "middleware-manifest.json")),
    functionsConfig: await readJson(path.join(projectDir, ".next", "server", "functions-config-manifest.json")),
  });

  // Split + bundle into a fresh output folder.
  const outDir = path.join(projectDir, OUT_DIR);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const split = await splitOutput(projectDir, outDir, { middleware, config: marker, cacheComponents });
  for (const f of split.userDropped) log(`[oxypages] Note: ${f} isn't used for server-rendered apps. Set headers and redirects in next.config instead.`);
  if (cacheComponents) {
    report.frozen_pages = split.frozen;
    warn(cacheComponentsWarning(split.frozen));
    if (!hint) log("[oxypages] Note: Cache Components was found only after the build, so a cached page the server answers may still try to refresh in the background and fail. Write cacheComponents: true in next.config itself to avoid this.");
  }

  let meta;
  try {
    meta = await bundleWorker(projectDir, outDir, { ssrRoot, env, log, nextVersion, adapterVersion: adapter.version, buildId: split.buildId });
  } catch (e) {
    return { ok: false, exit: EXIT_SSR.unsupported, message: `Preparing the server code failed: ${e.message}.`, report };
  }

  // Size and startup.
  const metafile = await readJson(path.join(projectDir, ".open-next", "server-functions", "default", "handler.mjs.meta.json"));
  const top = topPackages(metafile, 5);
  const size = sizeReport({ rawBytes: meta.raw_bytes, gzipBytes: meta.gzip_bytes, top });
  const startup = startupReport(meta.startup_ms);
  Object.assign(report, { raw_bytes: meta.raw_bytes, gzip_bytes: meta.gzip_bytes, startup_ms: meta.startup_ms, top, routes: split.counts, seed_pages: split.seedPages, cache_entries: split.cacheEntries, build_id: split.buildId, middleware: Boolean(middleware), edge404: split.table.edge404 });
  if (size.level === "fail") return { ok: false, exit: EXIT_SSR.tooLarge, message: size.message, report };
  if (size.level === "warn") warn(size.message);
  else log(`[oxypages] ${size.message}`);
  if (startup.level === "warn") warn(startup.message);
  else log(`[oxypages] ${startup.message}`);

  // Reads files at runtime: warning only (owner 2026-12-16).
  const signals = await collectRuntimeFileSignals(projectDir);
  for (const w of runtimeFileWarnings(signals)) warn(w);
  report.runtime_files = { tracedFiles: signals.tracedFiles, modules: signals.modules };

  // The project's own server code for the API's code gate (M7): never the whole bundle.
  const projectCode = projectCodeFile(signals.sources);
  await writeFile(path.join(outDir, SSR_PREFIX, PROJECT_CODE_FILE), JSON.stringify(projectCode));
  report.project_code = { files: projectCode.files.length, of: projectCode.total, truncated: projectCode.truncated };

  const c = split.counts;
  log(`[oxypages] Routes: ${c.static} served as files, ${c.isr} cached and refreshed (ISR), ${c.worker} rendered on request, ${c.dynamic} dynamic.${middleware ? ` Middleware runs on ${c.middleware} prerendered pages.` : ""}`);
  await writeFile(path.join(outDir, SSR_PREFIX, "report.json"), JSON.stringify(report, null, 2));
  return { ok: true, outputDir: path.relative(projectDir, outDir).split(path.sep).join("/"), report };
}

/** Customer words for a Cache Components build (planRoutes `frozen`); no dashes, no provider names. */
export function cacheComponentsWarning(frozen) {
  const what =
    frozen > 0
      ? `so ${frozen === 1 ? "the 1 page that would refresh on a schedule is served as built and only changes when you deploy again (revalidatePath and revalidateTag don't refresh it either)." : `the ${frozen} pages that would refresh on a schedule are served as built and only change when you deploy again (revalidatePath and revalidateTag don't refresh them either).`}`
      : "so cached pages stay as built and only change when you deploy again (revalidatePath and revalidateTag don't refresh them).";
  return `This app turns on Cache Components (cacheComponents in next.config). OxyPages can't refresh pages cached this way in the background yet, ${what} Parts of pages rendered on request still run on every visit.`;
}

/** A cheap textual hint that the user's next.config turns on Cache Components / PPR. */
export async function cacheComponentsHint(projectDir) {
  for (const f of ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.mts"]) {
    const p = path.join(projectDir, f);
    if (!existsSync(p)) continue;
    const text = await readFile(p, "utf8").catch(() => "");
    return /\b(cacheComponents|ppr|dynamicIO)\s*:\s*(true|['"]incremental['"])/.test(text);
  }
  return false;
}
