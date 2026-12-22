import { basename, join, resolve } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { api, ApiError, zipForm } from "./api.js";
import { currentToken, readLink, writeLink } from "./config.js";
import { listFiles, prepare, readPackageJson } from "./project.js";
import { makeZip } from "./zip.js";
import { deployChanged } from "./changed.js";
import { findProjectConfig, readBuildFromConfig, withConfigFile } from "./project-config.js";
import { prebuiltOutput } from "./build.js";
import { isNextServerApp } from "./source.js";
import { deploySource } from "./source-deploy.js";
import { outputFiles, readBuildInfo } from "./ssr-build.js";
import { deployPrebuiltSsr } from "./prebuilt-ssr.js";

// No-account caps: the api's APP_DROP_MAX_TOTAL_BYTES / APP_DROP_MAX_FILES.
// Checked here only to fail fast; the API checks again.
const TEMP_MAX_BYTES = 25 * 1024 * 1024;
const TEMP_MAX_FILES = 500;
// Signed in, ZIP fallback only: the api's FILE_LIMITS.zipUploadBytes. The
// changed-files path (src/changed.js) has no client-side cap: plan limits are
// the server's call.
const KEYED_MAX_ZIP = 100 * 1024 * 1024;
// Builds whose output is a single-page app (client-side routes): the first
// production deploy of a new project switches SPA mode on, as a Git build does.
const SPA_FRAMEWORKS = new Set(["Vite", "Create React App", "Angular"]);

const mb = (n) => `${(n / (1024 * 1024)).toFixed(n < 1024 * 1024 ? 2 : 1)} MB`;

function minutesUntil(iso) {
  const ms = Date.parse(iso) - Date.now();
  return Number.isFinite(ms) ? Math.max(1, Math.round(ms / 60_000)) : null;
}

/**
 * opts: { dir, temporary, name, project, build, prebuilt, buildCommand, output, root, includeIgnored, token, install, json }
 * ui:   { log, step, ok, warn, bold, dim }
 */
export async function deploy(opts, ui) {
  const root = resolve(opts.dir || ".");
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`${opts.dir} is not a folder.`);

  const token = opts.temporary ? null : currentToken(opts.token);
  // oxypages.json / vercel.json / netlify.toml: its build command and output
  // folder unless the flags say otherwise; the file travels with the upload.
  const config = findProjectConfig(root);
  const fromConfig = readBuildFromConfig(config);
  // A Next.js app that needs a server (no output: "export"): OxyPages builds it from the
  // source, like a GitHub push (src/source-deploy.js). Flags that ask for a local build or
  // an existing output folder keep today's path.
  const localChoice = opts.prebuilt || opts.output || opts.buildCommand || opts.build === false;
  if (!localChoice && isNextServerApp(root)) {
    ui.step("Detected Next.js (needs a server)");
    if (!token) {
      throw new Error(
        "This Next.js app needs a server, so OxyPages builds it for you from its source. That needs a free account:\n" +
          "run  oxypages login  and deploy again. Or add  output: \"export\"  to next.config for a static site that deploys without one.",
      );
    }
    return deploySource(root, { name: opts.name, project: opts.project, token, json: opts.json, includeIgnored: opts.includeIgnored }, ui);
  }

  let prepared;
  if (opts.prebuilt) {
    // --prebuilt (vercel deploy --prebuilt): never build; upload what  oxypages build  produced.
    const pre = prebuiltOutput(root, opts);
    if (pre.warning) ui.warn(pre.warning);
    // A server-rendered build from  oxypages build  (src/ssr-build.js): its own intake.
    if (pre.ssr && !opts.output) return deployServerBuild(root, resolve(root, pre.output), opts, ui);
    prepared = { dir: resolve(root, pre.output), label: pre.output, framework: pre.framework, built: true };
  } else {
    if (config && (fromConfig.buildCommand || fromConfig.output) && !opts.buildCommand && !opts.output) ui.step(`Using build settings from ${config.name}`);
    const buildCommand = opts.buildCommand || fromConfig.buildCommand;
    const preferredOutput = fromConfig.output && fromConfig.output !== "." ? fromConfig.output : undefined;
    prepared = prepare(root, { build: opts.build !== false, buildCommand, output: opts.output, preferredOutput, install: opts.install, quiet: !!opts.json }, ui.log);
  }
  if (prepared.framework) ui.step(`Detected ${prepared.framework.name}`);

  const leftOut = [];
  const files = withConfigFile(listFiles(prepared.dir, { isProjectRoot: prepared.dir === root, includeIgnored: opts.includeIgnored, leftOut }), config, prepared.dir === root);
  const isHtml = (rel) => /\.html?$/i.test(rel);
  const home = opts.root || "index.html";
  const hiddenPage = leftOut.includes(home) ? home : files.some((f) => isHtml(f.rel)) ? null : leftOut.find(isHtml);
  if (hiddenPage) throw new Error(`.gitignore hides ${hiddenPage}, so it would be left out. To upload the files .gitignore hides too, add  --include-ignored.`);
  if (files.length === 0) throw new Error(`There is nothing to deploy in ${prepared.label}.`);
  if (!files.some((f) => isHtml(f.rel))) throw new Error(`${prepared.label === "." ? "This folder" : prepared.label} has no HTML page to serve.`);
  if (prepared.dir === root) refusePrivateKeys(files);
  const total = files.reduce((s, f) => s + f.size, 0);

  if (!token) {
    if (total > TEMP_MAX_BYTES || files.length > TEMP_MAX_FILES) {
      throw new Error(
        `${prepared.label === "." ? "This folder" : prepared.label} is ${mb(total)} in ${files.length} files. Without an account the limit is ` +
          `${mb(TEMP_MAX_BYTES)} and ${TEMP_MAX_FILES} files.\nRun  oxypages login  (free) and deploy again.`,
      );
    }
  }

  ui.step(`Deploying ${prepared.label === "." ? "this folder" : `${prepared.label}/`} (${files.length} file${files.length === 1 ? "" : "s"}, ${mb(total)})`);
  const note = leftOutNote(leftOut);
  if (note) ui.warn(note);
  const spa = !!prepared.framework && SPA_FRAMEWORKS.has(prepared.framework.name);
  const result = await (token ? deployToAccount(root, files, token, opts, ui, spa) : deployTemporary(makeZip(files), opts, ui));
  return result && note ? { ...result, warnings: [...result.warnings, note] } : result;
}

/** One line on what .gitignore kept out of the upload, or null. */
export function leftOutNote(leftOut) {
  if (!leftOut.length) return null;
  const one = leftOut.length === 1;
  const names = [...leftOut].sort().slice(0, 3).join(", ") + (leftOut.length > 3 ? ", ..." : "");
  return `Left out ${leftOut.length} file${one ? "" : "s"} that .gitignore hides (${names}). To upload ${one ? "it" : "them"} too, add --include-ignored.`;
}

/** A cloud service account's key file next to the site's own files would get a public address. */
function refusePrivateKeys(files) {
  for (const f of files) {
    if (!/\.json$/i.test(f.rel) || f.size > 64 * 1024) continue;
    if (/"private_key"\s*:\s*"-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\\[rn])+[A-Za-z0-9+/=]{40}/.test(readFileSync(f.abs, "utf8"))) {
      throw new Error(`${f.rel} holds a private key, and every uploaded file is public. Move it out of this folder or add it to .gitignore, then deploy again.`);
    }
  }
}

/** The ZIP for the fallback paths, built only when one is needed. */
function zipFor(files) {
  const zip = makeZip(files);
  if (zip.length > KEYED_MAX_ZIP) {
    throw new Error(`The upload is ${mb(zip.length)} zipped; the limit for a ZIP upload is ${mb(KEYED_MAX_ZIP)}. Update the CLI (npx oxypages@latest), which uploads only new or changed files.`);
  }
  return zip;
}

/**
 * The changed-files path works for any project with an index.html at the top
 * of the folder. A custom --root page (served at /) still goes through the
 * ZIP upload, which knows how to place it.
 */
export function canDeployChanged(files, opts) {
  return files.some((f) => f.rel === "index.html") && (!opts.root || opts.root === "index.html");
}

function reportDeployed(res, opts, ui, name) {
  if (opts.json) return { temporary: false, url: res.url, project: res.project, deployment_number: res.deployment_number, created: !!res.created, warnings: res.warnings ?? [] };
  for (const w of res.warnings ?? []) ui.warn(w);
  if (res.created) ui.step(`Created project ${ui.bold(res.project?.name ?? name)} and linked this folder to it`);
  ui.ok(`Deployed to ${ui.bold(res.url)}${res.deployment_number ? ui.dim(`  (deployment #${res.deployment_number})`) : ""}`);
  return null;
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

async function deployToAccount(root, files, token, opts, ui, spa) {
  const link = opts.project ? null : readLink(root);
  const project = opts.project || link?.projectId || null;
  const pkg = readPackageJson(root);
  const name = opts.name || (typeof pkg?.name === "string" ? pkg.name.replace(/^@[^/]+\//, "") : null) || basename(root);

  let site = null;
  if (project) {
    site = await findProject(project, token);
    // A GitHub-connected project takes --prebuilt deploys (the server accepts direct
    // deploys there since 2026-12-09, Vercel parity); a plain upload still points at the repo.
    if (site?.git && !opts.prebuilt) {
      throw new Error(`${site.name} deploys from GitHub: push to its branch, or deploy your own build with  oxypages build  then  oxypages --prebuilt.`);
    }
  }

  if (canDeployChanged(files, opts)) {
    let res;
    try {
      res = await deployChanged({ files, token, project: site?.id ?? project, name, spa }, ui);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) throw new Error("Your sign-in is no longer valid (the key was revoked or expired). Run  oxypages login  again.");
      // A project the key can see but does not own (a teammate's): the changed-files
      // route is owner-only, the ZIP upload below takes it as before.
      if (e instanceof ApiError && e.status === 404 && site) res = null;
      else if (e instanceof ApiError && e.status === 404 && link && !opts.project) {
        throw new Error(`The project this folder was linked to (${link.subdomain || link.projectId}) no longer exists. Run  oxypages unlink  and deploy again to create a new one.`);
      } else if (e instanceof ApiError && e.code === "git_linked") throw new Error(`${e.message}\nThis project deploys from GitHub: push to its branch instead.`);
      else throw e;
    }
    if (res) {
      if (res.project && (!link || link.projectId !== res.project.id)) {
        writeLink(root, { projectId: res.project.id, subdomain: res.project.subdomain, name: res.project.name, url: res.url });
      }
      return reportDeployed(res, opts, ui, name);
    }
    // An older API without the changed-files route: the ZIP upload below.
  }

  const zip = zipFor(files);
  if (site && site.kind !== "app") return deployToHtmlProject(root, zip, token, site, link, opts, ui);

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
  return reportDeployed(res, opts, ui, name);
}

/**
 * --prebuilt for a server-rendered Next.js build (2026-12-19): the whole output folder, server
 * parts under .oxypages/ssr/ included, to the prebuilt intake with the build's toolchain record.
 */
async function deployServerBuild(root, dir, opts, ui) {
  const token = opts.temporary ? null : currentToken(opts.token);
  if (!token) throw new Error("A server-rendered app deploys to an account. Run  oxypages login  (free) and deploy again.");
  const buildInfo = readBuildInfo(root);
  if (!buildInfo) throw new Error("The last build's record (.oxypages/output/build-info.json) is missing. Run  oxypages build  again.");
  const files = outputFiles(dir);
  if (!files.some((f) => f.rel === ".oxypages/ssr/worker/meta.json")) throw new Error("The last build's output has no server code. Run  oxypages build  again.");
  const link = opts.project ? null : readLink(root);
  const project = opts.project || link?.projectId || null;
  const pkg = readPackageJson(root);
  const name = opts.name || (typeof pkg?.name === "string" ? pkg.name.replace(/^@[^/]+\//, "") : null) || basename(root);
  const total = files.reduce((s, f) => s + f.size, 0);
  ui.step(`Deploying the server-rendered build (${files.length} files, ${mb(total)}, toolchain ${buildInfo.toolchain})`);
  let res;
  try {
    res = await deployPrebuiltSsr({ files, buildInfo, token, project, name }, ui);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) throw new Error("Your sign-in is no longer valid (the key was revoked or expired). Run  oxypages login  again.");
    if (e instanceof ApiError && e.status === 404 && link && !opts.project) {
      throw new Error(`The project this folder was linked to (${link.subdomain || link.projectId}) no longer exists. Run  oxypages unlink  and deploy again to create a new one.`);
    }
    throw e;
  }
  if (res.project && (!link || link.projectId !== res.project.id)) {
    writeLink(root, { projectId: res.project.id, subdomain: res.project.subdomain, name: res.project.name, url: res.url });
  }
  return reportDeployed(res, opts, ui, name);
}
