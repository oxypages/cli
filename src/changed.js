import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { api as realApi, ApiError } from "./api.js";

/**
 * CHANGED-FILES DEPLOYS (2026-12-09). Instead of zipping the whole folder,
 * send the API a list of {path, size, sha256}; it copies every file an
 * earlier deployment of the project already stored and answers with one
 * presigned upload URL per file it still needs. Only those are sent, straight
 * to storage, then the deployment is finalized. Big sites stop hitting the
 * ZIP ceiling and a redeploy uploads only what changed.
 *
 * Returns null when the server is older than this route (the caller then
 * falls back to the ZIP upload).
 */

const PUT_CONCURRENCY = 8;
const PUT_ATTEMPTS = 3;

export function sha256File(abs) {
  return createHash("sha256").update(readFileSync(abs)).digest("hex");
}

/** files: [{rel, abs, size}] from listFiles -> the manifest entries. */
export function manifestEntries(files, hash = sha256File) {
  return files.map((f) => ({ path: f.rel, size: f.size, sha256: hash(f.abs) }));
}

/** The route is not there (an older API): Hono answers a plain-text 404/405, no JSON. */
export function routeMissing(e) {
  return e instanceof ApiError && (e.status === 404 || e.status === 405) && (e.body == null || typeof e.body !== "object");
}

export async function mapLimit(items, n, fn) {
  let i = 0;
  const run = async () => {
    while (i < items.length) {
      const item = items[i++];
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}

export async function putWithRetry(u, abs, fetchImpl) {
  let last;
  for (let attempt = 1; attempt <= PUT_ATTEMPTS; attempt++) {
    try {
      const res = await fetchImpl(u.url, { method: u.method || "PUT", headers: u.headers || {}, body: readFileSync(abs) });
      if (res.ok) return;
      last = new Error(`Uploading ${u.path} failed (${res.status}).`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) {
      last = new Error(`Uploading ${u.path} failed (${e?.cause?.code || e.message}).`);
    }
    await new Promise((r) => setTimeout(r, 500 * attempt));
  }
  throw last;
}

const POLL_LIMIT_MS = 30 * 60_000;

/** Asks for a pending finalize's result until it is there (or 30 minutes pass). */
export async function pollFinalize(api, first, ui, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  ui.step("Finishing the deployment (a large site takes a little longer)");
  const started = Date.now();
  let wait = first.poll_after_ms || 3000;
  for (;;) {
    await sleep(wait);
    let r;
    try {
      r = await api("/webapps/deploy/finalize/status", { method: "POST", body: { poll_token: first.poll_token } });
    } catch (e) {
      // A network blip or a proxy error while asking: ask again; the server keeps working.
      if (e instanceof ApiError && (e.status === 0 || e.status >= 500) && Date.now() - started < POLL_LIMIT_MS) continue;
      throw e;
    }
    if (!r?.pending) return r;
    if (Date.now() - started > POLL_LIMIT_MS) throw new Error("The deployment is still finishing after 30 minutes. Check the project's deployments in the dashboard.");
    wait = r.poll_after_ms || wait;
  }
}

/**
 * opts: { files, token, project, name, spa, environment }
 * deps: { api, fetch, hash } (tests)
 */
export async function deployChanged(opts, ui, deps = {}) {
  const api = deps.api ?? realApi;
  const fetchImpl = deps.fetch ?? fetch;
  const entries = manifestEntries(opts.files, deps.hash);
  let m;
  try {
    m = await api("/webapps/deploy/manifest", {
      method: "POST",
      token: opts.token,
      body: { project: opts.project ?? undefined, name: opts.project ? undefined : opts.name, environment: opts.environment ?? "production", files: entries, spa: !!opts.spa },
    });
  } catch (e) {
    if (routeMissing(e)) return null;
    throw e;
  }

  const byPath = new Map(opts.files.map((f) => [f.rel, f]));
  const upload = m.upload ?? [];
  const bytes = upload.reduce((s, u) => s + (byPath.get(u.path)?.size ?? 0), 0);
  ui.step(`Uploading ${upload.length} new or changed file${upload.length === 1 ? "" : "s"} (${(bytes / (1024 * 1024)).toFixed(1)} MB)${m.deduped ? `, ${m.deduped} unchanged reused` : ""}`);
  await mapLimit(upload, PUT_CONCURRENCY, async (u) => {
    const f = byPath.get(u.path);
    if (!f) throw new Error(`The upload list names ${u.path}, which is not in this folder.`);
    await putWithRetry(u, f.abs, fetchImpl);
  });

  let fin;
  for (let attempt = 1; ; attempt++) {
    try {
      // X-Oxy-Async: a big site can take longer to finish than a proxy keeps a
      // request open (Cloudflare: 100 s), so the server may answer 202 with a
      // poll_token and the CLI asks again until the deployment is live.
      fin = await api("/webapps/deploy/finalize", { method: "POST", token: opts.token, headers: { "x-oxy-async": "1" }, body: { project: m.project.id, deployment_id: m.deployment_id, spa: !!opts.spa } });
      if (fin?.pending && fin.poll_token) fin = await pollFinalize(api, fin, ui, deps.sleep);
      break;
    } catch (e) {
      // retry: true = transient on the server (storage hiccup); the deployment is still pending.
      if (attempt < 3 && e instanceof ApiError && e.body?.retry) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
        continue;
      }
      throw e;
    }
  }
  return { ...fin, project: m.project, created: !!m.created, uploaded: upload.length, deduped: m.deduped ?? 0, skipped: m.skipped ?? [] };
}
