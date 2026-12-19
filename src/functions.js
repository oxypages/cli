import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { api, ApiError } from "./api.js";

/**
 * Edge Functions from the command line (2026-12-19), shaped like Supabase's CLI:
 *
 *   oxypages functions new <name>       writes functions/<name>/index.js (nothing is sent)
 *   oxypages functions deploy [name]    creates the function on its first deploy, then new versions;
 *                                       no name = every folder under functions/
 *   oxypages functions list             your Edge Functions with their addresses
 *   oxypages functions logs <name>      recent requests and console output
 *
 * One function = one JavaScript file (no imports, no npm packages): the server checks the code.
 * Calls /v1/functions (API key routes, the twins of the MCP Edge Function tools).
 */

export const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/;
export const ENTRY_FILES = ["index.js", "index.mjs"];
export const MAX_CODE_BYTES = 1024 * 1024;

export const STARTER = `// An OxyPages Edge Function. It answers every path and method of its address.
// Secrets and connected databases or buckets are in ctx.env (for example ctx.env.DB).
// Deploy:  npx oxypages functions deploy {{name}}
export default async function handler(request, ctx) {
  const url = new URL(request.url);
  if (url.pathname === "/") {
    return Response.json({ hello: "world", method: request.method });
  }
  return Response.json({ error: "Not found" }, { status: 404 });
}
`;

export function nameProblem(name) {
  if (!name) return "Give the function a name, for example:  oxypages functions new hello";
  if (!NAME_RE.test(name)) return `"${name}" isn't a valid name. Use lowercase letters, numbers and dashes, starting and ending with a letter or number (up to 50 characters).`;
  return null;
}

/** The entry file of functions/<name>/, or null. */
export function entryOf(dir) {
  for (const f of ENTRY_FILES) {
    const p = join(dir, f);
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  return null;
}

/** Every functions/<name>/ folder with an entry file, sorted by name. */
export function localFunctions(root) {
  const base = join(root, "functions");
  if (!existsSync(base) || !statSync(base).isDirectory()) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory() && NAME_RE.test(d.name))
    .map((d) => ({ name: d.name, file: entryOf(join(base, d.name)) }))
    .filter((f) => f.file)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function newFunction(root, name) {
  const problem = nameProblem(name);
  if (problem) throw new Error(problem);
  const dir = join(root, "functions", name);
  const existing = entryOf(dir);
  if (existing) throw new Error(`${relative(root, existing)} already exists. Edit it, then run  oxypages functions deploy ${name}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "index.js");
  writeFileSync(file, STARTER.replaceAll("{{name}}", name));
  return file;
}

async function listRemote(token) {
  const r = await api("/v1/functions", { token });
  if (r.enabled === false) throw new ApiError("Edge Functions aren't available on this account yet.", 404, "not_enabled", r);
  return r;
}

/** A function by name, id or address (function-xxxxxxxx / its URL). */
export function findFunction(list, ref) {
  const want = String(ref).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return (
    list.find((f) => f.name === want) ||
    list.find((f) => f.id === want) ||
    list.find((f) => f.host === want || (f.host && f.host.split(".")[0] === want)) ||
    null
  );
}

function readCode(file) {
  const code = readFileSync(file, "utf8");
  if (!code.trim()) throw new Error(`${file} is empty.`);
  if (Buffer.byteLength(code) > MAX_CODE_BYTES) throw new Error(`${file} is over 1 MB. An Edge Function is one file of up to 1 MB.`);
  return code;
}

/**
 * Deploy one or more functions. Targets: [{name, file}]. The list is read once, so a
 * name that doesn't exist yet is created (with its code) instead of deployed.
 */
export async function deployFunctions(targets, { token, ui }) {
  const { functions = [] } = await listRemote(token);
  const results = [];
  for (const t of targets) {
    const code = readCode(t.file);
    const existing = findFunction(functions, t.name);
    ui.step(`${existing ? "Deploying" : "Creating"} ${ui.bold(t.name)} from ${t.display ?? t.file}`);
    if (existing) {
      const r = await api(`/v1/functions/${existing.id}/deploy`, { method: "POST", token, body: { code } });
      results.push({ name: t.name, id: existing.id, created: false, version: r.version, url: r.url || existing.url });
    } else {
      const r = await api("/v1/functions", { method: "POST", token, body: { name: t.name, code } });
      const fn = r.function;
      if (r.deploy && r.deploy.ok === false) {
        // The function exists now (its address is reserved); the code was refused.
        throw new ApiError(`${t.name} was created at ${fn.url}, but its code was refused: ${r.deploy.error}`, 400, r.deploy.code, r);
      }
      functions.push(fn);
      results.push({ name: t.name, id: fn.id, created: true, version: r.deploy?.version ?? null, url: r.deploy?.url || fn.url });
    }
    const last = results[results.length - 1];
    ui.ok(`${t.name}${last.version ? ` version ${last.version}` : ""}: ${ui.bold(last.url)}`);
  }
  return results;
}

/** What `functions deploy [name] [--file]` deploys, from the folder layout. */
export function deployTargets(root, name, file) {
  if (file) {
    const problem = nameProblem(name);
    if (problem) throw new Error(name ? problem : "With --file, name the function too:  oxypages functions deploy <name> --file <path>");
    const p = resolve(root, file);
    if (!existsSync(p)) throw new Error(`${file} doesn't exist.`);
    return [{ name, file: p, display: file }];
  }
  if (name) {
    const problem = nameProblem(name);
    if (problem) throw new Error(problem);
    const p = entryOf(join(root, "functions", name));
    if (!p) throw new Error(`No functions/${name}/index.js here. Create it with  oxypages functions new ${name}  or pass --file <path>.`);
    return [{ name, file: p, display: relative(root, p) }];
  }
  const all = localFunctions(root);
  if (!all.length) throw new Error("No functions/<name>/index.js in this folder. Start one with  oxypages functions new <name>");
  return all.map((f) => ({ ...f, display: relative(root, f.file) }));
}

export async function listFunctions({ token }) {
  return listRemote(token);
}

export async function functionLogs(ref, { token, level, limit }) {
  const { functions = [] } = await listRemote(token);
  const fn = findFunction(functions, ref);
  if (!fn) throw new Error(`No Edge Function called "${ref}". See yours with  oxypages functions list`);
  const q = new URLSearchParams();
  if (level) q.set("level", level);
  if (limit) q.set("limit", String(limit));
  const r = await api(`/v1/functions/${fn.id}/logs${q.size ? `?${q}` : ""}`, { token });
  return { fn, entries: r.entries ?? [] };
}

/** One log entry as text lines, oldest line first. */
export function formatEntry(e) {
  const head = `${e.ts}  ${e.method ?? "-"} ${e.path ?? "/"}  ${e.status ?? e.outcome}${e.durationMs != null ? `  ${e.durationMs} ms` : ""}${e.deployment ? `  v${e.deployment}` : ""}`;
  const lines = [head];
  for (const l of e.logs ?? []) lines.push(`    ${l.l.padEnd(5)} ${l.m}`);
  if (e.exception) lines.push(`    error ${e.exception.name}: ${e.exception.message}`);
  if (e.droppedLines) lines.push(`    (${e.droppedLines} more lines not kept)`);
  return lines;
}
