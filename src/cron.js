/**
 * oxypages cron - Cron Jobs from the terminal (owner 2026-12-21: "Bulk all
 * CRON article and support"). The twin of the dashboard's Functions > Cron
 * Jobs tab, through the API's /v1/cron-jobs (the dashboard's own routes, so
 * the same plan limits, checks and wording).
 *
 * A cron job is a plain https URL the account calls on a schedule, like
 * cron-job.org. It belongs to the ACCOUNT, not to a project.
 *
 * SECURITY, by design:
 * - Header values are secrets (Authorization: Bearer <secret>). A value is
 *   typed at a hidden prompt (`--header Authorization`) or piped in on stdin,
 *   never shown, never printed. `--header "Name: value"` on the command line
 *   is accepted only for headers whose name doesn't look secret.
 * - The API never returns header values (headerNames only), and an update
 *   keeps the saved values of the headers you don't touch.
 * - `rm` asks first (or needs --yes when there is no terminal to ask on).
 */
import { readFileSync } from "node:fs";
import { api, ApiError } from "./api.js";
import { APP_URL } from "./config.js";

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];
export const BODY_TYPES = ["json", "form", "text"];
const BODY_METHODS = ["POST", "PUT", "PATCH", "DELETE"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Header names whose value must not be typed on the command line (shell history, ps, CI logs). */
const SECRET_HEADER = /(auth|key|token|secret|pass|cookie|session|signature|credential)/i;

/** An API refusal with its Upgrade link made absolute. */
export function cronError(e) {
  if (!(e instanceof ApiError)) return e;
  const href = e.body?.upgradeHref;
  if (typeof href !== "string" || !href) return e;
  const url = /^https?:\/\//.test(href) ? href : `${APP_URL}${href.startsWith("/") ? "" : "/"}${href}`;
  return new ApiError(`${e.message} Upgrade: ${url}`, e.status, e.code, e.body);
}

async function call(apiFn, path, opts) {
  try {
    return await apiFn(path, opts);
  } catch (e) {
    throw cronError(e);
  }
}

export async function listCron({ token, apiFn = api }) {
  return call(apiFn, "/v1/cron-jobs", { token });
}

/** A job by id or exact title (case-insensitive). Pure. */
export function findJob(jobs, ref) {
  const r = String(ref ?? "").trim();
  if (!r) throw new Error("Name the cron job (its title or id). See them with  oxypages cron ls");
  const byId = jobs.find((j) => j.id === r.toLowerCase());
  if (byId) return byId;
  const hits = jobs.filter((j) => j.title.toLowerCase() === r.toLowerCase());
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`${hits.length} cron jobs are called "${r}". Use the id instead: ${hits.map((j) => j.id).join(", ")}`);
  throw new Error(`No cron job called "${r}". See them with  oxypages cron ls`);
}

/** The job behind a title or id. */
export async function resolveJob(ref, { token, apiFn = api }) {
  const r = String(ref ?? "").trim();
  if (UUID_RE.test(r)) return { id: r.toLowerCase() };
  const list = await listCron({ token, apiFn });
  return findJob(list?.jobs ?? [], r);
}

/**
 * --header values -> [{name, value}] where value null = "ask for it hidden".
 * "Name" asks; "Name: value" only for headers that don't look secret. Pure.
 */
export function parseHeaderArgs(list = []) {
  const out = [];
  for (const raw of list) {
    const text = String(raw);
    const i = text.indexOf(":");
    const name = (i === -1 ? text : text.slice(0, i)).trim();
    if (!name) throw new Error(`"${text}" isn't a header. Use --header Name (you type the value hidden) or --header "Name: value".`);
    if (out.some((h) => h.name.toLowerCase() === name.toLowerCase())) throw new Error(`The ${name} header is given twice.`);
    if (i === -1) {
      out.push({ name, value: null });
      continue;
    }
    const value = text.slice(i + 1).trim();
    if (SECRET_HEADER.test(name)) {
      throw new Error(`Don't put the ${name} value on the command line (your shell history keeps it). Use  --header ${name}  and type it at the hidden prompt, or pipe it in.`);
    }
    out.push({ name, value });
  }
  return out;
}

/** --notify none | all | switch-off,failure,recovery -> {off, failure, recovery}. Pure. */
export function parseNotify(raw) {
  if (raw === undefined) return undefined;
  const words = String(raw).toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (words.length === 1 && words[0] === "none") return { off: false, failure: false, recovery: false };
  if (words.length === 1 && words[0] === "all") return { off: true, failure: true, recovery: true };
  const n = { off: false, failure: false, recovery: false };
  for (const w of words) {
    if (w === "switch-off" || w === "off" || w === "switched-off") n.off = true;
    else if (w === "failure" || w === "failures") n.failure = true;
    else if (w === "recovery" || w === "recovered") n.recovery = true;
    else throw new Error(`--notify takes none, all, or a list of switch-off, failure, recovery (not "${w}").`);
  }
  return n;
}

/** The computer's time zone, else UTC. */
export function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** "example.com/tasks/cleanup" from a URL, for a job without --title. Pure. */
export function titleFromUrl(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname === "/" ? "" : u.pathname}`.slice(0, 80);
  } catch {
    return String(url).slice(0, 80);
  }
}

/** --body / --body-file -> the body text (undefined = not given). */
export function bodyFrom(o, readFile = (p) => readFileSync(p, "utf8")) {
  if (o.body !== undefined && o["body-file"] !== undefined) throw new Error("Use --body or --body-file, not both.");
  if (o["body-file"] !== undefined) return readFile(o["body-file"]);
  return o.body;
}

/**
 * The full job the API stores, from the options and (for update) the saved
 * job. Headers: `headers` holds the new ones with their values; saved headers
 * not removed or replaced are sent as {name, value: null} so the API keeps
 * their values. Pure.
 */
export function jobBody(o, { existing = null, headers = [], removeHeaders = [], body, notify } = {}) {
  const e = existing ?? {};
  const method = (o.method ?? e.method ?? "GET").toUpperCase();
  if (!METHODS.includes(method)) throw new Error(`--method is one of ${METHODS.join(", ")}.`);
  if (o["body-type"] !== undefined && !BODY_TYPES.includes(o["body-type"])) throw new Error("--body-type is json, form or text.");
  const url = o.url ?? e.url;
  if (!url) throw new Error("Give the URL to call:  oxypages cron add https://example.com/tasks/cleanup --schedule @hourly");
  const schedule = o.schedule ?? e.schedule;
  if (!schedule) throw new Error('Give a schedule: --schedule "0 9 * * *" (five fields), or @hourly, @daily, @weekly, @monthly.');
  let timeoutS = e.timeoutS;
  if (o.timeout !== undefined) {
    timeoutS = Number(o.timeout);
    if (!Number.isInteger(timeoutS) || timeoutS < 1) throw new Error("--timeout is a whole number of seconds.");
  }

  const drop = new Set(removeHeaders.map((n) => n.toLowerCase()));
  const replaced = new Set(headers.map((h) => h.name.toLowerCase()));
  for (const n of removeHeaders) {
    if (!(e.headerNames ?? []).some((x) => x.toLowerCase() === n.toLowerCase())) throw new Error(`This job has no ${n} header to remove.`);
  }
  const kept = (e.headerNames ?? []).filter((n) => !drop.has(n.toLowerCase()) && !replaced.has(n.toLowerCase())).map((name) => ({ name, value: null }));

  let text = body !== undefined ? body : (e.body ?? null);
  let bodyType = o["body-type"] ?? e.bodyType ?? null;
  // A method without a body (GET, HEAD) drops the saved one; a body given with it is an error the API words.
  if (body === undefined && !BODY_METHODS.includes(method)) text = null;
  if (text === "") text = null;
  if (text === null) bodyType = null;
  else bodyType ??= "json";

  return {
    title: o.title ?? e.title ?? titleFromUrl(url),
    url,
    method,
    headers: [...kept, ...headers],
    body: text,
    bodyType,
    ...(timeoutS !== undefined ? { timeoutS } : {}),
    schedule,
    timeZone: o.tz ?? e.timeZone ?? localTimeZone(),
    ...(notify ? { notify } : e.notify ? { notify: e.notify } : {}),
  };
}

export async function createCron(body, { token, apiFn = api }) {
  return call(apiFn, "/v1/cron-jobs", { method: "POST", token, body });
}

export async function getCron(id, { token, apiFn = api }) {
  return call(apiFn, `/v1/cron-jobs/${encodeURIComponent(id)}`, { token });
}

export async function updateCron(id, body, { token, apiFn = api }) {
  return call(apiFn, `/v1/cron-jobs/${encodeURIComponent(id)}`, { method: "POST", token, body });
}

/** pause | resume | run | delete */
export async function cronAction(id, action, { token, apiFn = api }) {
  return call(apiFn, `/v1/cron-jobs/${encodeURIComponent(id)}/${action}`, { method: "POST", token, body: {} });
}

export async function cronRuns(id, { token, apiFn = api }) {
  return call(apiFn, `/v1/cron-jobs/${encodeURIComponent(id)}/runs`, { token });
}

/* ------------------------------------------------------------ words */

export const STATE_WORDS = { active: "Active", paused: "Paused", off_failures: "Switched Off" };
export const OUTCOME_WORDS = { ok: "Succeeded", failed: "Failed", timeout: "Timed Out", error: "Couldn't Run", skipped: "Skipped" };

/** "Succeeded 200 in 312 ms" / "Timed Out: No answer within 30 seconds." Pure. */
export function runWords(run) {
  const head = OUTCOME_WORDS[run.outcome] ?? run.outcome;
  const status = run.status !== null && run.status !== undefined ? ` ${run.status}` : "";
  const ms = run.durationMs !== null && run.durationMs !== undefined ? ` in ${run.durationMs} ms` : "";
  const err = run.outcome !== "ok" && run.error ? `: ${run.error}` : "";
  return `${head}${status}${ms}${err}`;
}

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** "1 of 3 cron jobs on your Free Functions plan, at most every hour. 12 runs this month." Pure. */
export function limitsLine(list) {
  const l = list?.limits;
  if (!l) return "";
  const n = list.jobs?.length ?? 0;
  const month = list.accountLimit;
  const runs = typeof month?.used === "number" ? month.used : list.usage?.runsThisMonth;
  const of = typeof (month?.runsMonth ?? l.runsMonth) === "number" ? (month?.runsMonth ?? l.runsMonth) : null;
  const runsText =
    typeof runs === "number"
      ? of !== null
        ? ` ${runs.toLocaleString("en-US")} of ${of.toLocaleString("en-US")} runs this month.`
        : ` ${runs.toLocaleString("en-US")} ${runs === 1 ? "run" : "runs"} this month.`
      : "";
  return `${n} of ${l.jobs} cron jobs on your ${cap(l.tier)} Functions plan, at most ${l.everyWords}.${runsText}`;
}
