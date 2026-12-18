// Automatic rendering for Next.js (specs/NEXTJS-SSR-2026-12.md section 14).
//
// Only for a job whose `ssr` carries `auto` (the API sends it for accounts with the
// next_ssr gate and the "Next.js" preset). The rule:
//   - output: "export" in the user's next.config  -> static export
//   - otherwise the BUILD decides: the app needs a server when it has a route rendered
//     on request (dynamic pages, route handlers / API routes), server actions, or
//     middleware / proxy. Prerendered and ISR pages alone do not (they export fine).
//
// Which build runs first follows the live deployment (`auto.first`): "export" (the
// usual case, today's build byte for byte) or "server". A second build runs only when
// the first one shows the other mode is needed (a project switching), never in the
// steady state. build.mjs runs the builds; this file holds the decisions (pure, unit
// tested in test/next-auto.test.ts) and the small file work around them.

import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { MARKER, NEXT_CONFIG_FILES } from "./next-export.mjs";
import { SERVER_MARKER, middlewareMatchers } from "./next-ssr.mjs";

/** Routes Next lists that are never the app's own pages. */
const INTERNAL = new Set(["/_not-found", "/_global-error", "/_error", "/_app", "/_document", "/404", "/500"]);

/** Pure: the auto flags of a job (null when the build is not automatic). */
export function autoOf(job) {
  const a = job?.ssr?.adapter === "opennext" && job.preset?.id === "nextjs" && job.preset?.mode === "ssr" ? job.ssr.auto : null;
  if (!a || typeof a !== "object") return null;
  return { first: a.first === "server" ? "server" : "export", everServer: a.everServer === true };
}

/** Pure, cheap: does next.config's text set output: "export"? A hint for which build to try first; the marker decides. */
export function configTextSaysExport(text) {
  return /\boutput\s*:\s*["'`]export["'`]/.test(String(text ?? ""));
}

export async function configHintsExport(projectDir) {
  const file = NEXT_CONFIG_FILES.find((f) => existsSync(path.join(projectDir, f)));
  if (!file) return false;
  return configTextSaysExport(await readFile(path.join(projectDir, file), "utf8").catch(() => ""));
}

/**
 * Pure: which build runs first. The user's own output: "export" (text hint) wins over
 * everything; then Cache Components (text hint, next-ssr.mjs cacheComponentsHint), which a
 * static export always refuses after the whole build ("`cacheComponents` is not yet supported
 * with `output: 'export'`", Next 16.5), so the export would only waste a build; then the live
 * deployment (`auto.first`). Returns { first, why: "export_hint" | "cache_components" | "history" }.
 */
export function firstBuildOf({ first, exportHint = false, ccHint = false }) {
  if (exportHint) return { first: "export", why: "export_hint" };
  if (ccHint) return { first: "server", why: "cache_components" };
  return { first: first === "server" ? "server" : "export", why: "history" };
}

/**
 * Pure: what in a finished Next.js build needs a server, from its manifests.
 *   prerender         .next/prerender-manifest.json
 *   routesManifest    .next/routes-manifest.json
 *   appPathRoutes     .next/app-path-routes-manifest.json ("/api/x/route" -> "/api/x")
 *   pagesManifest     .next/server/pages-manifest.json ("/api/x" -> "pages/api/x.js", "/about" -> "pages/about.html")
 *   serverActions     .next/server/server-reference-manifest.json ({ node, edge })
 *   middleware        middlewareMatchers() result (null = none)
 * Returns { pages, api, actions, middleware, needsServer, known }. `known` is false when the
 * route manifests could not be read (then the caller keeps whatever the build already is).
 */
export function serverNeeds({ prerender, routesManifest, appPathRoutes, pagesManifest, serverActions, middleware }) {
  const prerendered = new Set(Object.keys(prerender?.routes ?? {}));
  const prerenderedPatterns = new Set(Object.keys(prerender?.dynamicRoutes ?? {}));
  const handlers = new Set(
    Object.entries(appPathRoutes ?? {})
      .filter(([k]) => k.endsWith("/route"))
      .map(([, v]) => v),
  );
  const pm = pagesManifest && typeof pagesManifest === "object" ? pagesManifest : {};
  const pagesApi = new Set(Object.keys(pm).filter((p) => p === "/api" || p.startsWith("/api/")));
  let pages = 0;
  let api = 0;
  const seen = new Set();
  const visit = (page, dynamic) => {
    if (typeof page !== "string" || seen.has(page) || INTERNAL.has(page)) return;
    seen.add(page);
    const isApi = pagesApi.has(page) || handlers.has(page);
    let onRequest;
    if (pagesApi.has(page)) onRequest = true; // Pages Router API routes always run on request
    else if (typeof pm[page] === "string" && pm[page].endsWith(".html")) onRequest = false; // automatically static
    else onRequest = dynamic ? !prerenderedPatterns.has(page) && !prerendered.has(page) : !prerendered.has(page);
    if (!onRequest) return;
    if (isApi) api++;
    else pages++;
  };
  for (const r of routesManifest?.staticRoutes ?? []) visit(r?.page, false);
  for (const r of routesManifest?.dynamicRoutes ?? []) visit(r?.page, true);
  for (const p of pagesApi) visit(p, /\[/.test(p));
  // "use cache" functions are listed in the same manifest ($$RSC_SERVER_CACHE_n): not server actions.
  const isAction = (v) => !(typeof v?.exportedName === "string" && v.exportedName.startsWith("$$RSC_SERVER_CACHE"));
  const actions = [serverActions?.node, serverActions?.edge].reduce((n, m) => n + Object.values(m ?? {}).filter(isAction).length, 0);
  const mw = Boolean(middleware);
  const known = Boolean(routesManifest && (Array.isArray(routesManifest.staticRoutes) || Array.isArray(routesManifest.dynamicRoutes)));
  return { pages, api, actions, middleware: mw, needsServer: pages > 0 || api > 0 || actions > 0 || mw, known };
}

async function readJson(p) {
  try {
    return JSON.parse(await readFile(p, "utf8"));
  } catch {
    return null;
  }
}

/** serverNeeds() for the build in `projectDir` (distDir from the marker the wrapped config wrote, else .next). */
export async function readServerNeeds(projectDir, distDir = ".next") {
  const n = path.join(projectDir, distDir || ".next");
  const middleware = middlewareMatchers({
    middlewareManifest: await readJson(path.join(n, "server", "middleware-manifest.json")),
    functionsConfig: await readJson(path.join(n, "server", "functions-config-manifest.json")),
  });
  return serverNeeds({
    prerender: await readJson(path.join(n, "prerender-manifest.json")),
    routesManifest: await readJson(path.join(n, "routes-manifest.json")),
    appPathRoutes: await readJson(path.join(n, "app-path-routes-manifest.json")),
    pagesManifest: await readJson(path.join(n, "server", "pages-manifest.json")),
    serverActions: await readJson(path.join(n, "server", "server-reference-manifest.json")),
    middleware,
  });
}

/**
 * Pure: after a static export that SUCCEEDED, is a server still needed? Next exports an app
 * with middleware or Pages Router API routes with only a warning and drops them, so those
 * two are read from the build. Never when the user's own config asked for the export.
 */
export function exportStillNeedsServer(needs, userExport) {
  if (userExport) return false;
  return Boolean(needs && (needs.middleware || needs.api > 0));
}

const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const list = (parts) => (parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);

/** Pure: "2 API routes, middleware and 1 page that renders on request" (customer words, no dashes). */
export function describeNeeds(needs) {
  const parts = [];
  if (needs?.api) parts.push(n(needs.api, "API route", "API routes"));
  if (needs?.middleware) parts.push("middleware");
  if (needs?.actions) parts.push("server actions");
  if (needs?.pages) parts.push(needs.pages === 1 ? "1 page that renders on request" : `${needs.pages} pages that render on request`);
  return list(parts);
}

/**
 * Pure: the decision as recorded on the deployment (manifest body `rendering`, API
 * deployments.next_rendering). why:
 *   output_export  next.config sets output: "export"
 *   no_server      nothing needs a server
 *   needs_server   the build shows what needs one
 *   export_failed  the static export stopped on a server feature the counts do not name
 */
export function renderingRecord({ mode, needs, userExport = false, exportFailed = false, cacheComponents = false, everServer = false, builds = 1 }) {
  const c = { pages: needs?.pages ?? 0, api: needs?.api ?? 0, actions: needs?.actions ?? 0, middleware: Boolean(needs?.middleware) };
  let why;
  if (mode === "static") why = userExport ? "output_export" : "no_server";
  // Cache Components with nothing else that needs a server: a static export can't hold it, which is
  // "export_failed" in the API's terms (its reasons are a closed list; the extra flag is ignored there).
  else why = needs?.needsServer ? "needs_server" : exportFailed || cacheComponents ? "export_failed" : "needs_server";
  const rec = { v: 1, mode, why, ...c, first_server: mode === "server" && !everServer, builds };
  if (mode === "server" && cacheComponents) rec.cache_components = true;
  return rec;
}

/** Pure: the one build-log line that says which mode was chosen and why. */
export function decisionLine(rec) {
  if (rec.mode === "static") {
    return rec.why === "output_export"
      ? '[oxypages] Rendering: Static. Your next.config sets output: "export", so this is a static export.'
      : "[oxypages] Rendering: Static. Nothing in this app needs a server, so every page is built ahead of time and served as files.";
  }
  const what = describeNeeds(rec);
  const because = what
    ? `This app has ${what}, so it needs a server.`
    : rec.cache_components
      ? "This app turns on Cache Components (cacheComponents in next.config), which a static export can't include, so it needs a server."
      : "The static export stopped on a feature that needs a server (the lines above show which).";
  return `[oxypages] Rendering: Server. ${because} Pages built ahead of time are still served from the cache.`;
}

/** Pure: said once, when a project renders on the server for the first time. */
export const FIRST_SERVER_LINE =
  '[oxypages] This project now renders on the server for the first time. Pages rendered on request, API routes, server actions and middleware count toward Functions from now on. For a static site instead, set output: "export" in next.config or pick the Next.js (Static Export) preset under Git & Build.';

/** Pure: the first line of an automatic build (firstBuildOf's answer). */
export function firstLine({ first, why }) {
  const lead = "[oxypages] Next.js: OxyPages picks static or server rendering on every build.";
  if (first === "export") return `${lead} Building a static export first.`;
  if (why === "cache_components") return `${lead} This app turns on Cache Components, which a static export can't include, so it is built for server rendering.`;
  return `${lead} Building for server rendering first, like the live deployment.`;
}

/** Pure: the reason a second build runs. */
export function switchLine(to, needs) {
  if (to === "server") {
    const what = describeNeeds(needs);
    return `[oxypages] This app needs a server${what ? ` (${what})` : ""}. Building it again for server rendering.`;
  }
  return "[oxypages] Nothing in this app needs a server any more. Building it again as a static export.";
}

/** Customer message: the user's own output: "export" with server features (exit 19). */
export const USER_EXPORT_SERVER_FEATURES =
  'This Next.js app uses server features, but your next.config sets output: "export", so OxyPages builds it as a static export, which can\'t include them. Remove output: "export" to let OxyPages run them on a server, or remove the features the lines above name.';

/** Customer message: the Next.js (Static Export) preset with server features (exit 19, gated accounts). */
export const STATIC_PRESET_SERVER_FEATURES =
  "This Next.js app uses server features, and the Framework Preset is Next.js (Static Export), which can't include them. Pick the Next.js preset under Git & Build to run them on a server, or remove the features the lines above name.";

/**
 * The next.config files as they are now, so a second build starts from the user's own
 * config (the first build edited it in the clone). restore() puts them back, removes a
 * config we created, and clears our markers and server-build scratch.
 */
export async function snapshotNextConfig(projectDir) {
  const saved = new Map();
  for (const f of NEXT_CONFIG_FILES) {
    const p = path.join(projectDir, f);
    if (existsSync(p)) saved.set(f, await readFile(p));
  }
  return {
    async restore() {
      for (const f of NEXT_CONFIG_FILES) {
        const p = path.join(projectDir, f);
        if (saved.has(f)) await writeFile(p, saved.get(f));
        else await rm(p, { force: true });
      }
      for (const m of [MARKER, SERVER_MARKER]) await rm(path.join(projectDir, m), { force: true });
      await rm(path.join(projectDir, ".oxypages", "ssr-build"), { recursive: true, force: true });
      await rm(path.join(projectDir, ".oxypages", "ssr-out"), { recursive: true, force: true });
    },
  };
}

/**
 * Where a SERVER build put its files: the config's distDir (server marker), else .next.
 * A static export always builds in .next (Next moves a custom distDir to the export folder).
 */
export async function distDirOf(projectDir) {
  const j = await readJson(path.join(projectDir, SERVER_MARKER));
  return j && typeof j.distDir === "string" && j.distDir.trim() ? j.distDir.trim() : ".next";
}

/** The user's own `output` as the wrapped config recorded it (export marker or server marker), or null. */
export async function userOutputOf(projectDir) {
  for (const m of [MARKER, SERVER_MARKER]) {
    const j = await readJson(path.join(projectDir, m));
    if (j && typeof j.output === "string") return j.output;
  }
  return null;
}
