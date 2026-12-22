import { basename } from "node:path";
import { api as realApi, ApiError } from "./api.js";
import { readLink, writeLink } from "./config.js";
import { readPackageJson } from "./project.js";
import { listSourceFiles, packSource } from "./source.js";

/**
 * DIRECT DEPLOY BY SOURCE UPLOAD (2026-12-19), the twin of plain `vercel deploy`: a Next.js
 * app that needs a server is packed (src/source.js), uploaded, and built by OxyPages exactly
 * as a GitHub push is (same builder, same plan limits, the project's Environment Variables).
 *
 *   POST /webapps/source        -> project (made on the first deploy) + a presigned PUT
 *   PUT  <storage>              the .tar.gz (skipped when the server already has this exact one)
 *   POST /webapps/source/build  -> build id
 *   GET  /webapps/source/builds/:id[/log]?project=   status + the log so far, until it ends
 *
 * Production only, like every `oxypages` deploy to an account.
 */

const POLL_MS = 2500;
const MAX_WAIT_MS = 60 * 60_000;
const mb = (n) => `${(n / (1024 * 1024)).toFixed(n < 1024 * 1024 ? 2 : 1)} MB`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The server's refusal, with its upgrade link when it has one. */
function refusal(e) {
  if (!(e instanceof ApiError)) return e;
  if (e.status === 401) return new Error("Your sign-in is no longer valid (the key was revoked or expired). Run  oxypages login  again.");
  const up = e.body?.upgrade_url;
  return new Error(up ? `${e.message}\nUpgrade: ${up}` : e.message);
}

/** An existing project by id or subdomain (null when absent or the list can't be read). */
async function findProject(project, token, api) {
  try {
    const { sites } = await api("/v1/sites", { token });
    return (sites ?? []).find((s) => s.id === project || s.subdomain === project) ?? null;
  } catch {
    return null;
  }
}

/** Prints log lines past `seen`; returns the new count. */
function printNew(text, seen, ui) {
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  for (let i = seen; i < lines.length; i++) ui.log(ui.dim(`  ${lines[i]}`));
  return Math.max(seen, lines.length);
}

/**
 * opts: { name, project, token, json, includeIgnored }   ui: { log, step, ok, warn, bold, dim }
 * deps (tests): { api, fetch, sleep, now, pack }
 */
export async function deploySource(root, opts, ui, deps = {}) {
  const api = deps.api ?? realApi;
  const doFetch = deps.fetch ?? fetch;
  const wait = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  const token = opts.token;

  const link = opts.project ? null : readLink(root);
  const projectRef = opts.project || link?.projectId || null;
  const pkg = readPackageJson(root);
  const name = opts.name || (typeof pkg?.name === "string" ? pkg.name.replace(/^@[^/]+\//, "") : null) || basename(root);

  if (projectRef) {
    const site = await findProject(projectRef, token, api);
    if (site?.git) {
      throw new Error(`${site.name} deploys from GitHub: push to its branch, or deploy your own build with  oxypages build  then  oxypages --prebuilt.`);
    }
  }

  const packed = (deps.pack ?? packSource)(root, listSourceFiles(root, { includeIgnored: opts.includeIgnored }));
  ui.step(`Packing the source to build on OxyPages (${packed.files} file${packed.files === 1 ? "" : "s"}, ${mb(packed.bytes)} packed)`);

  let start;
  try {
    start = await api("/webapps/source", {
      method: "POST",
      token,
      body: { project: projectRef, name: projectRef ? null : name, sha256: packed.sha256, bytes: packed.bytes, framework: "nextjs" },
    });
  } catch (e) {
    if (e instanceof ApiError && e.status === 404 && link && !opts.project) {
      throw new Error(`The project this folder was linked to (${link.subdomain || link.projectId}) no longer exists. Run  oxypages unlink  and deploy again to create a new one.`);
    }
    throw refusal(e);
  }
  const project = start.project;
  if (project && (!link || link.projectId !== project.id)) {
    writeLink(root, { projectId: project.id, subdomain: project.subdomain, name: project.name, url: `https://${project.subdomain}.myoxypages.com` });
  }
  if (start.created) ui.step(`Created project ${ui.bold(project.name)} and linked this folder to it`);

  if (start.upload) {
    ui.step(`Uploading ${mb(packed.bytes)}`);
    let res;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        res = await doFetch(start.upload.url, { method: start.upload.method || "PUT", headers: start.upload.headers || {}, body: packed.archive });
        if (res.ok || (res.status < 500 && res.status !== 429)) break;
      } catch (e) {
        res = { ok: false, status: 0, statusText: e?.cause?.code || e.message };
      }
      await wait(1000 * attempt);
    }
    if (!res?.ok) throw new Error(`Uploading the source failed (${res?.status || res?.statusText}). Try again.`);
  } else {
    ui.step("These files are already on OxyPages: not uploading them again");
  }

  let started;
  try {
    started = await api("/webapps/source/build", { method: "POST", token, body: { project: project.id, sha256: packed.sha256, bytes: packed.bytes, snapshot: packed.snapshot } });
  } catch (e) {
    throw refusal(e);
  }
  const buildId = started.build_id;
  ui.step(`Building on OxyPages${started.note ? ` (${started.note})` : ""}`);

  const q = `?project=${encodeURIComponent(project.id)}`;
  let seen = 0;
  let build = null;
  let view = null;
  // Why a queued build waits (the platform-wide queue or another build on the account, 2026-12-19): said once per reason.
  let lastNote = started.note ?? null;
  const t0 = now();
  for (;;) {
    try {
      view = await api(`/webapps/source/builds/${buildId}${q}`, { token });
      build = view.build;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) throw refusal(e);
      // A blip: ask again.
    }
    if (build?.status === "queued" && build.note && build.note !== lastNote) {
      ui.step(build.note);
      lastNote = build.note;
    }
    if (view?.log?.state === "ok") {
      try {
        const text = await (deps.logText ?? logText)(`/webapps/source/builds/${buildId}/log${q}`, token);
        if (typeof text === "string") seen = printNew(text, seen, ui);
      } catch {
        /* the log is best effort */
      }
    }
    if (build && ["ready", "error", "canceled"].includes(build.status)) break;
    if (now() - t0 > MAX_WAIT_MS) {
      throw new Error(`The build is still running after ${Math.round(MAX_WAIT_MS / 60_000)} minutes. Check it in the dashboard: ${started.dashboard_url}`);
    }
    await wait(POLL_MS);
  }

  if (build.status !== "ready") {
    const why = build.reason ? `${build.reason.title}${build.reason.fix ? `\n${build.reason.fix}` : ""}` : build.status === "canceled" ? "The build was canceled." : "The build failed.";
    const extra = build.detail && !why.includes(build.detail) ? `\n${build.detail}` : "";
    const up = build.upgradeHref ? `\nUpgrade: ${build.upgradeHref.startsWith("http") ? build.upgradeHref : `https://app.oxypages.com${build.upgradeHref}`}` : "";
    // The log streamed above; the dashboard's Deployment History lists failed builds too (since 2026-12-19).
    const where = started.dashboard_url ? `\nDetails: ${started.dashboard_url}` : "";
    throw new Error(`${why}${extra}${up}${where}${seen ? "" : `\nBuild id: ${buildId}`}`);
  }

  const url = build.url || view.project?.productionUrl || `https://${project.subdomain}.myoxypages.com`;
  if (opts.json) {
    return { temporary: false, url, project, created: !!start.created, build_id: buildId, deployment_number: build.deploymentNumber ?? null, live: !!build.isCurrent, warnings: [] };
  }
  if (build.isCurrent || !build.unpromoted) {
    ui.ok(`Deployed to ${ui.bold(url)}${build.deploymentNumber ? ui.dim(`  (deployment #${build.deploymentNumber})`) : ""}`);
  } else {
    ui.warn(`Built as deployment #${build.deploymentNumber}, but it is not live: an earlier deployment is pinned. Make it live in the dashboard: ${started.dashboard_url}`);
  }
  return null;
}

/** GET a text route (the log). Null when it isn't readable yet. */
async function logText(path, token) {
  const { API_URL } = await import("./config.js");
  const { VERSION } = await import("./api.js");
  const res = await fetch(`${API_URL}${path}`, { headers: { authorization: `Bearer ${token}`, "user-agent": `oxypages-cli/${VERSION} node/${process.versions.node}`, "x-oxy-agent": "oxypages-cli" } });
  if (!res.ok) return null;
  return res.text();
}
