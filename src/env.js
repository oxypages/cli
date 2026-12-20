/**
 * oxypages env - environment variables from the terminal (the twin of
 * `vercel env ls / add / update / rm`; owner 2026-12-20: "If vercel have this
 * cli we need to have it too ... just make sure its still secure").
 *
 * SECURITY, by design:
 * - A value is NEVER a command-line argument (shell history, `ps` and CI logs
 *   would keep it). It comes from a hidden prompt, or from stdin when piped:
 *     printf %s "$STRIPE_KEY" | oxypages env add STRIPE_SECRET_KEY
 * - A value is never printed, echoed or written to disk, and the API never
 *   returns one: on OxyPages values are write-only, so there is no `env pull`.
 * - The API key needs the Environment Variables permissions (a full key such
 *   as the one `oxypages login` makes has them). Every change shows in the
 *   account's Audit Log with the key's name.
 * - `add` refuses to overwrite an existing variable (use `update`), and `rm`
 *   asks first (or needs --yes when there is no terminal to ask on).
 */
import { api, ApiError } from "./api.js";
import { readLink } from "./config.js";
import { findFunction } from "./functions.js";

export const ENVIRONMENTS = ["production", "preview"];
export const KINDS = ["secret", "plain", "build"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The positional environment (default production), or an error message. Pure. */
export function environmentOf(raw) {
  if (raw === undefined || raw === "") return { environment: "production" };
  const e = String(raw).toLowerCase();
  if (e === "prod") return { environment: "production" };
  if (ENVIRONMENTS.includes(e)) return { environment: e };
  if (e === "development") return { error: "OxyPages has production and preview environments (no development). For local development keep a .env file on your computer." };
  return { error: `Unknown environment "${raw}". Use production or preview.` };
}

/** One value read from a pipe: drop ONE trailing newline (echo adds it), keep everything else. Pure. */
export function stripOneNewline(s) {
  return s.endsWith("\r\n") ? s.slice(0, -2) : s.endsWith("\n") ? s.slice(0, -1) : s;
}

/**
 * Where the variables live: an Edge Function (--function), a project
 * (--project id or subdomain) or the project this folder is linked to.
 */
export async function envTarget({ token, root, project, fn, apiFn = api }) {
  if (fn) {
    const r = await apiFn("/v1/functions", { token });
    if (r?.enabled === false) throw new ApiError("Edge Functions aren't available on this account yet.", 404, "not_enabled");
    const f = findFunction(r?.functions ?? [], fn);
    if (!f) throw new Error(`No Edge Function called "${fn}". See yours with  oxypages functions list`);
    return { base: `/v1/functions/${encodeURIComponent(f.id)}/env`, label: `Edge Function ${f.name}`, isFunction: true };
  }
  let id = project ?? null;
  let label = project ?? null;
  if (!id) {
    const link = readLink(root);
    if (!link?.projectId) throw new Error("This folder isn't linked to a project. Deploy it first, or name one with --project <id or subdomain> (or --function <name>).");
    return { base: `/v1/sites/${encodeURIComponent(link.projectId)}/env`, label: link.name || link.subdomain || link.projectId, isFunction: false };
  }
  const { sites } = await apiFn("/v1/sites", { token });
  const s = (sites ?? []).find((x) => x.id === id || x.subdomain === id || x.name === id);
  if (s) {
    id = s.id;
    label = s.name || s.subdomain;
  } else if (!UUID_RE.test(id)) {
    throw new Error(`No project "${project}" on this account. See yours with  oxypages projects`);
  }
  return { base: `/v1/sites/${encodeURIComponent(id)}/env`, label, isFunction: false };
}

export async function listEnv(target, { token, environment, apiFn = api }) {
  const r = await apiFn(target.base, { token });
  const all = r?.variables ?? [];
  return environment ? all.filter((v) => (v.environment ?? "production") === environment) : all;
}

/**
 * Add (or with replace: true, update) one variable. The value travels only in
 * the request body over HTTPS.
 */
export async function setEnv(target, { token, key, value, kind, environment, replace, apiFn = api }) {
  const existing = await listEnv(target, { token, environment, apiFn });
  const found = existing.find((v) => v.key === key);
  if (found && !replace) {
    throw new Error(`${key} already exists in ${environment}. Replace it with  oxypages env update ${key}${environment === "production" ? "" : ` ${environment}`}`);
  }
  if (!found && replace) {
    throw new Error(`${key} doesn't exist in ${environment} yet. Add it with  oxypages env add ${key}${environment === "production" ? "" : ` ${environment}`}`);
  }
  const body = { key, value, ...(kind ? { kind } : {}), ...(target.isFunction ? {} : { environment }) };
  const r = await apiFn(target.base, { method: "POST", token, body });
  return { created: !found, kind: r?.kind ?? kind ?? null };
}

export async function removeEnv(target, { token, key, environment, apiFn = api }) {
  const q = new URLSearchParams({ confirm: "true", ...(target.isFunction ? {} : { environment }) });
  await apiFn(`${target.base}/${encodeURIComponent(key)}?${q}`, { method: "DELETE", token });
}

/* ------------------------------------------------------------ terminal input */

/** Everything piped on stdin (only call when stdin is not a terminal). */
export async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

/** A hidden prompt on the terminal: nothing typed is shown. Ctrl-C cancels. */
export function readHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(question);
    let value = "";
    const done = (err) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (buf) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(Object.assign(new Error("Cancelled."), { cancelled: true }));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " " || ch === "\t") value += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

/** A yes/no question on the terminal; default no. */
export function confirm(question) {
  return new Promise((resolve) => {
    process.stderr.write(`${question} (y/N) `);
    process.stdin.resume();
    process.stdin.once("data", (buf) => {
      process.stdin.pause();
      resolve(/^y(es)?$/i.test(buf.toString("utf8").trim()));
    });
  });
}

/* ------------------------------------------------------- shared variables */
/*
 * Shared variables (2026-12-21, NOT RELEASED): set once on the account, used
 * by many projects and Edge Functions (Account > Environment Variables in the
 * dashboard). A project's own variable with the same name wins. Same security
 * rules as above: the value comes from a hidden prompt or a pipe, never an
 * argument, and is never shown. Only a key for the whole account (not one
 * limited to some projects) can use these.
 */

/** "production", "preview" or nothing (both). Pure. */
export function sharedEnvironments(raw) {
  if (raw === undefined || raw === "") return { environments: ["production", "preview"] };
  const e = environmentOf(raw);
  return e.error ? { error: e.error } : { environments: [e.environment] };
}

/** --link all | a comma list of projects / Edge Functions (id, subdomain, name) -> "all" | ids, or an error. Pure. */
export function resolveLinks(raw, sites, functions) {
  if (raw === undefined || raw === "") return { link: [] };
  if (String(raw).trim().toLowerCase() === "all") return { link: "all" };
  const ids = [];
  for (const ref of String(raw).split(",").map((s) => s.trim()).filter(Boolean)) {
    const s = sites.find((x) => x.id === ref || x.subdomain === ref || x.name === ref);
    const f = s ? null : findFunction(functions, ref);
    if (!s && !f) return { error: `No project or Edge Function called "${ref}" on this account.` };
    ids.push((s ?? f).id);
  }
  return { link: [...new Set(ids)] };
}

async function accountTargets({ token, apiFn }) {
  const [{ sites = [] } = {}, fns] = await Promise.all([apiFn("/v1/sites", { token }), apiFn("/v1/functions", { token }).catch(() => ({ functions: [] }))]);
  return { sites, functions: fns?.functions ?? [] };
}

/** The one project or Edge Function a link/unlink is about: --function, --project, or this folder's project. */
export async function linkTargetId({ token, root, project, fn, apiFn = api }) {
  const t = await envTarget({ token, root, project, fn, apiFn });
  const m = /^\/v1\/(?:sites|functions)\/([^/]+)\/env$/.exec(t.base);
  return { id: decodeURIComponent(m[1]), label: t.label };
}

export async function listShared({ token, apiFn = api }) {
  const r = await apiFn("/v1/env/shared", { token });
  return { variables: r?.variables ?? [], sites: r?.sites ?? [] };
}

/** Add (or with replace, update) one shared variable. link: "all" | ids (added to, never removed). */
export async function setShared({ token, key, value, kind, environments, link, replace, apiFn = api }) {
  const { variables } = await listShared({ token, apiFn });
  const found = variables.find((v) => v.key === key && v.environments.some((e) => environments.includes(e)));
  if (found && !replace) throw new Error(`${key} is already shared. Replace its value with  oxypages env update ${key} --shared`);
  if (!found && replace) throw new Error(`${key} isn't shared yet. Add it with  oxypages env add ${key} --shared`);
  const body = { key, value, environments: found ? found.environments : environments, link, ...(kind ? { kind } : {}) };
  const r = await apiFn("/v1/env/shared", { method: "POST", token, body });
  return { created: !found, kind: r?.kind ?? kind ?? found?.kind ?? null };
}

export async function removeShared({ token, key, environment, apiFn = api }) {
  const q = new URLSearchParams({ confirm: "true", ...(environment ? { environment } : {}) });
  await apiFn(`/v1/env/shared/${encodeURIComponent(key)}?${q}`, { method: "DELETE", token });
}

export async function linkShared({ token, key, siteId, all, environment, apiFn = api }) {
  const q = environment ? `?${new URLSearchParams({ environment })}` : "";
  return apiFn(`/v1/env/shared/${encodeURIComponent(key)}/link${q}`, { method: "POST", token, body: all ? { all: true } : { site_ids: [siteId] } });
}

export async function unlinkShared({ token, key, siteId, environment, apiFn = api }) {
  const q = new URLSearchParams({ confirm: "true", ...(environment ? { environment } : {}) });
  return apiFn(`/v1/env/shared/${encodeURIComponent(key)}/unlink?${q}`, { method: "POST", token, body: { site_id: siteId } });
}

export { accountTargets };
