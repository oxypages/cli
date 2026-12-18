// Next.js as a static export (2026-12-09).
//
// OxyPages runs no customer server code yet, so a Next.js project detected
// as the server preset ("nextjs") is built as a static export WITHOUT the
// user changing anything: before `next build`, the project's next.config is
// edited in the throwaway clone so the effective config is
//
//   the user's config (object, or a function, maybe async)
//   + output: "export"
//   + images.unoptimized: true   (unless a custom loader / loaderFile is set)
//
// and the output folder becomes "out" (or the config's distDir). An app that
// really uses server features (API routes, server actions, middleware,
// cookies/headers, dynamic routes without generateStaticParams) fails Next's
// own export checks; serverFeatureFailure() spots those lines so the build
// can say why in plain words (exit 19, server_features).
//
// The edit is made IN the user's config file, not by a wrapper that imports
// it: a next.config.ts importing another .ts file depends on Next's loader,
// and an extra file could be type-checked or linted by the build. Pure
// functions (rewriteNextConfig, serverFeatureFailure) are unit-tested; the
// file work is forceNextExport().

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// Next's own lookup order (next.config.js wins over .mjs, then .ts / .mts).
export const NEXT_CONFIG_FILES = ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.mts"];

// Written by the patched config when Next loads it: the effective distDir, so
// the builder knows where the export landed.
export const MARKER = ".oxypages-next-export.json";

export const HEADER = "/* eslint-disable */\n// @ts-nocheck\n";

// The merge, as source. Valid JavaScript and (under @ts-nocheck) TypeScript.
// `phase` / `ctx` are passed through to a function config.
export const WRAP_FN = `async function __oxypagesExport(__oxyUser, ...__oxyArgs) {
  const __oxyCfg = await (typeof __oxyUser === "function" ? __oxyUser(...__oxyArgs) : __oxyUser);
  const __oxyO = __oxyCfg && typeof __oxyCfg === "object" ? __oxyCfg : {};
  const __oxyImg = __oxyO.images && typeof __oxyO.images === "object" ? __oxyO.images : {};
  const __oxyCustom = (__oxyImg.loader && __oxyImg.loader !== "default") || __oxyImg.loaderFile;
  try {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(${JSON.stringify(MARKER)}, JSON.stringify({ distDir: typeof __oxyO.distDir === "string" ? __oxyO.distDir : null }));
  } catch {}
  return { ...__oxyO, output: "export", images: __oxyCustom ? __oxyImg : { ...__oxyImg, unoptimized: true } };
}`;

const ESM_SYNTAX = /^\s*(?:import\s[^(]|export\s)/m;
const EXPORT_DEFAULT = /^([ \t]*)export\s+default\b/gm;

/**
 * Returns the new config source, or null when this file cannot be edited
 * safely (then the build runs on the user's config unchanged and the
 * finalize message explains server rendering).
 *   kind: "esm" | "cjs"  - how the file is loaded
 */
export function rewriteNextConfig(source, kind) {
  return rewriteNextConfigWith(source, kind, WRAP_FN, "__oxypagesExport");
}

/**
 * The same edit with another merge function (`wrapSource` defines a function
 * named `wrapName`, called as wrapName(userConfig, ...nextArgs)). next-ssr.mjs
 * uses it for the server-rendering wrap.
 */
export function rewriteNextConfigWith(source, kind, wrapSource, wrapName) {
  if (kind === "cjs") {
    return `${HEADER}${source}\n;\n${wrapSource}\n{\n  const __oxyM = module.exports;\n  const __oxyUser = __oxyM && __oxyM.__esModule && "default" in __oxyM ? __oxyM.default : __oxyM;\n  module.exports = (...a) => ${wrapName}(__oxyUser, ...a);\n}\n`;
  }
  const matches = [...source.matchAll(EXPORT_DEFAULT)];
  if (matches.length !== 1) return null;
  const replaced = source.replace(EXPORT_DEFAULT, "$1const __oxyUser =");
  return `${HEADER}${replaced}\n;\n${wrapSource}\nexport default (...a) => ${wrapName}(__oxyUser, ...a);\n`;
}

/** How Node / Next load this config file: "esm" or "cjs". */
export function configKind(fileName, source, packageType) {
  if (fileName.endsWith(".mjs") || fileName.endsWith(".mts")) return "esm";
  if (fileName.endsWith(".ts")) return "esm"; // Next transpiles .ts; the default export is what it reads
  if (packageType === "module") return "esm";
  // An untyped .js with import/export is loaded as ESM (Node's syntax detection).
  if (packageType !== "commonjs" && ESM_SYNTAX.test(source)) return "esm";
  return "cjs";
}

/**
 * The same merge for automatic rendering (next-auto.mjs): the marker also records the
 * user's own `output`, so the build can tell a project that asked for a static export
 * from one OxyPages exported. WRAP_FN itself is unchanged (accounts without automatic
 * rendering get today's file byte for byte).
 */
export const WRAP_AUTO_FN = WRAP_FN.replace(
  "JSON.stringify({ distDir:",
  'JSON.stringify({ output: typeof __oxyO.output === "string" ? __oxyO.output : null, distDir:',
);

/**
 * Edits (or creates) next.config in `projectDir`. Returns
 *   { ok: true, file, created }  or  { ok: false, file, reason }
 * `recordOutput` (automatic rendering) uses WRAP_AUTO_FN.
 */
export async function forceNextExport(projectDir, { recordOutput = false } = {}) {
  return wrapNextConfig(projectDir, recordOutput ? WRAP_AUTO_FN : WRAP_FN, "__oxypagesExport");
}

/** forceNextExport with another merge function (see rewriteNextConfigWith). Same result shape. */
export async function wrapNextConfig(projectDir, wrapSource, wrapName) {
  let packageType = null;
  try {
    const pkg = JSON.parse(await readFile(path.join(projectDir, "package.json"), "utf8"));
    if (pkg && typeof pkg.type === "string") packageType = pkg.type;
  } catch {
    /* no package.json or unreadable: treat as untyped */
  }
  const file = NEXT_CONFIG_FILES.find((f) => existsSync(path.join(projectDir, f)));
  if (!file) {
    const created = "next.config.mjs";
    await writeFile(path.join(projectDir, created), `${HEADER}${wrapSource}\nexport default (...a) => ${wrapName}({}, ...a);\n`);
    return { ok: true, file: created, created: true };
  }
  const full = path.join(projectDir, file);
  const source = await readFile(full, "utf8");
  const next = rewriteNextConfigWith(source, configKind(file, source, packageType), wrapSource, wrapName);
  if (next === null) return { ok: false, file, reason: "its default export could not be found" };
  await writeFile(full, next);
  return { ok: true, file, created: false };
}

/** Where the export landed: the config's distDir if it set one, else "out". */
export async function exportDir(projectDir) {
  try {
    const m = JSON.parse(await readFile(path.join(projectDir, MARKER), "utf8"));
    if (m && typeof m.distDir === "string" && m.distDir.trim()) return m.distDir.trim();
  } catch {
    /* no marker: Next did not load the config (failed early) */
  }
  return "out";
}

// Next's own refusals when a static export meets a server feature (Next 13.4 - 16).
const SERVER_FEATURE_RES = [
  /cannot be used with ["'`]?output:\s*["'`]?export/i,
  /(?:is|are)n'?t supported with ["'`]?output:\s*["'`]?export/i,
  /not supported with static export/i,
  /isn't supported with static export/i,
  /missing ["'`]?generateStaticParams\(\)/i,
  /Dynamic server usage/i,
  /couldn't be rendered statically because it used/i,
  /with `dynamic = ["'`]force-dynamic["'`]` couldn't be exported/i,
  /getServerSideProps.*(?:export|static)/i,
  /Server Actions are not supported/i,
  /Middleware cannot be used/i,
  /API Routes cannot be used/i,
  /Route Handlers? .*(?:static export|output: export)/i,
  // A GET route handler (or robots.ts / opengraph-image.tsx) with no dynamic setting (Next 14 - 16):
  // 'export const dynamic = "force-static"/export const revalidate not configured on route "/x" with "output: export"'.
  /not configured on route .*with ["'`]?output:\s*["'`]?export/i,
  // Cache Components (the default of create-next-app 16.5), thrown by the export step after the whole
  // build (Next 16.5): "`cacheComponents` is not yet supported with `output: 'export'`. Remove ...".
  /is not (?:yet )?supported with ["'`]?output:\s*["'`]?export/i,
];

/** True when the build's last lines show Next refusing a server feature in export mode. */
export function serverFeatureFailure(lines) {
  const text = lines.join("\n");
  return SERVER_FEATURE_RES.some((re) => re.test(text));
}
