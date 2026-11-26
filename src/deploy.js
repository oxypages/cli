import { basename, resolve } from "node:path";
import { existsSync, statSync } from "node:fs";
import { api, ApiError, zipForm } from "./api.js";
import { currentToken, readLink, writeLink } from "./config.js";
import { listFiles, prepare, readPackageJson } from "./project.js";
import { makeZip } from "./zip.js";

// No-account caps: the api's APP_DROP_MAX_TOTAL_BYTES / APP_DROP_MAX_FILES.
// Checked here only to fail fast; the API checks again.
const TEMP_MAX_BYTES = 25 * 1024 * 1024;
const TEMP_MAX_FILES = 500;
// Signed in: the api's FILE_LIMITS.zipUploadBytes. Plan caps are the server's call.
const KEYED_MAX_ZIP = 100 * 1024 * 1024;

const mb = (n) => `${(n / (1024 * 1024)).toFixed(n < 1024 * 1024 ? 2 : 1)} MB`;

function minutesUntil(iso) {
  const ms = Date.parse(iso) - Date.now();
  return Number.isFinite(ms) ? Math.max(1, Math.round(ms / 60_000)) : null;
}

/**
 * opts: { dir, temporary, name, project, build, buildCommand, output, root, token, install, json }
 * ui:   { log, step, ok, warn, bold, dim }
 */
export async function deploy(opts, ui) {
  const root = resolve(opts.dir || ".");
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`${opts.dir} is not a folder.`);

  const token = opts.temporary ? null : currentToken(opts.token);
  const prepared = prepare(root, { build: opts.build !== false, buildCommand: opts.buildCommand, output: opts.output, install: opts.install, quiet: !!opts.json }, ui.log);
  if (prepared.framework) ui.step(`Detected ${prepared.framework.name}`);

  const files = listFiles(prepared.dir, { isProjectRoot: prepared.dir === root });
  if (files.length === 0) throw new Error(`There is nothing to deploy in ${prepared.label}.`);
  if (!files.some((f) => /\.html?$/i.test(f.rel))) throw new Error(`${prepared.label === "." ? "This folder" : prepared.label} has no HTML page to serve.`);
  const total = files.reduce((s, f) => s + f.size, 0);

  if (!token) {
    if (total > TEMP_MAX_BYTES || files.length > TEMP_MAX_FILES) {
      throw new Error(
        `${prepared.label === "." ? "This folder" : prepared.label} is ${mb(total)} in ${files.length} files. Without an account the limit is ` +
          `${mb(TEMP_MAX_BYTES)} and ${TEMP_MAX_FILES} files.\nRun  oxypages login  (free) and deploy again.`,
      );
    }
  }

  ui.step(`Uploading ${prepared.label === "." ? "this folder" : `${prepared.label}/`} (${files.length} file${files.length === 1 ? "" : "s"}, ${mb(total)})`);
  const zip = makeZip(files);
  if (token && zip.length > KEYED_MAX_ZIP) throw new Error(`The upload is ${mb(zip.length)} zipped; the limit is ${mb(KEYED_MAX_ZIP)}.`);

  if (!token) return deployTemporary(zip, opts, ui);
  return deployToAccount(root, zip, token, opts, ui);
}

async function deployTemporary(zip, opts, ui) {
  let res;
  try {
    res = await api("/drops/app", { method: "POST", form: zipForm(zip, { root: opts.root }) });
  } catch (e) {
    if (e instanceof ApiError && e.status === 429) {
      throw new Error(`${e.message}\nSigned-in deploys have their own, higher limits: run  oxypages login  and deploy again.`);
    }
    throw e;
  }
  const mins = minutesUntil(res.expires_at);
  if (opts.json) return { temporary: true, url: res.url, claim_url: res.claim_url, expires_at: res.expires_at, warnings: res.warnings ?? [] };
  for (const w of res.warnings ?? []) ui.warn(w);
  ui.ok(`Deployed to ${ui.bold(res.url)}`);
  ui.log("");
  ui.log(`This is a temporary deployment. It expires in ${mins ?? 30} minutes unless you claim it.`);
  ui.log(`Claim it to keep it live (don't share this link):`);
  ui.log(`  ${res.claim_url}`);
  ui.log("");
  ui.log(ui.dim("To deploy to your own account next time, run  oxypages login"));
  return null;
}

/**
 * An existing project by id or subdomain, from the account's project list.
 * Null when it isn't there or the list can't be read - the app deploy below
 * then answers with its own "not found".
 */
async function findProject(project, token) {
  try {
    const { sites } = await api("/v1/sites", { token });
    return (sites ?? []).find((s) => s.id === project || s.subdomain === project) ?? null;
  } catch {
    return null;
  }
}

/**
 * HTML PROJECTS (2026-11-26). /webapps/deploy only takes app projects, so
 * --project pointing at an uploaded-HTML project (made in the dashboard or by
 * the MCP create_site) failed with "Project not found". Those go through the
 * REST API's ZIP upload instead: POST /v1/sites/:id/deployments, a full
 * replace, the same as deploy_site.
 */
async function deployToHtmlProject(root, zip, token, site, link, opts, ui) {
  const form = new FormData();
  form.append("zip", new Blob([zip], { type: "application/zip" }), "site.zip");
  let res;
  try {
    res = await api(`/v1/sites/${encodeURIComponent(site.id)}/deployments`, { method: "POST", token, form });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) throw new Error("Your sign-in is no longer valid (the key was revoked or expired). Run  oxypages login  again.");
    throw e;
  }
  const url = res.url || site.url;
  if (!link || link.projectId !== site.id) writeLink(root, { projectId: site.id, subdomain: site.subdomain, name: site.name, url });
  if (opts.json) return { temporary: false, url, project: { id: site.id, subdomain: site.subdomain, name: site.name }, deployment_number: res.deployment_number, created: false, warnings: res.warnings ?? [] };
  for (const w of res.warnings ?? []) ui.warn(w);
  ui.ok(`Deployed to ${ui.bold(url)}${res.deployment_number ? ui.dim(`  (deployment #${res.deployment_number})`) : ""}`);
  return null;
}

async function deployToAccount(root, zip, token, opts, ui) {
  const link = opts.project ? null : readLink(root);
  const project = opts.project || link?.projectId || null;
  const pkg = readPackageJson(root);
  const name = opts.name || (typeof pkg?.name === "string" ? pkg.name.replace(/^@[^/]+\//, "") : null) || basename(root);

  if (project) {
    const site = await findProject(project, token);
    if (site && site.kind !== "app") {
      if (site.git) throw new Error(`${site.name} deploys from GitHub: push to its branch instead.`);
      return deployToHtmlProject(root, zip, token, site, link, opts, ui);
    }
  }

  let res;
  try {
    res = await api("/webapps/deploy", { method: "POST", token, form: zipForm(zip, { project, name: project ? null : name, root: opts.root }) });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) throw new Error("Your sign-in is no longer valid (the key was revoked or expired). Run  oxypages login  again.");
    if (e instanceof ApiError && e.status === 404 && link && !opts.project) {
      throw new Error(`The project this folder was linked to (${link.subdomain || link.projectId}) no longer exists. Run  oxypages unlink  and deploy again to create a new one.`);
    }
    if (e instanceof ApiError && e.code === "git_linked") {
      throw new Error(`${e.message}\nThis project deploys from GitHub: push to its branch instead.`);
    }
    throw e;
  }
  if (res.project && (!link || link.projectId !== res.project.id)) {
    writeLink(root, { projectId: res.project.id, subdomain: res.project.subdomain, name: res.project.name, url: res.url });
  }
  if (opts.json) return { temporary: false, url: res.url, project: res.project, deployment_number: res.deployment_number, created: !!res.created, warnings: res.warnings ?? [] };
  for (const w of res.warnings ?? []) ui.warn(w);
  if (res.created) ui.step(`Created project ${ui.bold(res.project?.name ?? name)} and linked this folder to it`);
  ui.ok(`Deployed to ${ui.bold(res.url)}${res.deployment_number ? ui.dim(`  (deployment #${res.deployment_number})`) : ""}`);
  return null;
}
