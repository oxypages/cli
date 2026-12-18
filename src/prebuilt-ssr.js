// `oxypages --prebuilt` for a server-rendered build (2026-12-19): uploads .oxypages/output/files
// (src/ssr-build.js) to the prebuilt intake. The server checks it like a build machine's output
// (toolchain version, file rules, caps) and publishes it with the same steps; nothing is built
// on OxyPages.
//
//   POST /webapps/deploy/prebuilt/manifest  {project?, name?, environment, files, build_info}
//   PUT  each missing file to its presigned URL
//   POST /webapps/deploy/prebuilt/finalize  {project, deployment_id}   (X-Oxy-Async + polling)

import { api as realApi, ApiError } from "./api.js";
import { manifestEntries, mapLimit, pollFinalize, putWithRetry } from "./changed.js";

const PUT_CONCURRENCY = 8;

/**
 * opts: { files: [{rel, abs, size}], buildInfo, token, project?, name?, environment? }
 * deps: { api, fetch, hash, sleep } (tests)
 */
export async function deployPrebuiltSsr(opts, ui, deps = {}) {
  const api = deps.api ?? realApi;
  const fetchImpl = deps.fetch ?? fetch;
  const entries = manifestEntries(opts.files, deps.hash);
  let m;
  try {
    m = await api("/webapps/deploy/prebuilt/manifest", {
      method: "POST",
      token: opts.token,
      body: { project: opts.project ?? undefined, name: opts.project ? undefined : opts.name, environment: opts.environment ?? "production", files: entries, build_info: opts.buildInfo },
    });
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 405) && (e.body == null || typeof e.body !== "object")) {
      throw new Error("OxyPages doesn't take prebuilt server-rendered uploads yet from this address. Update the CLI (npx oxypages@latest) and try again.");
    }
    throw e;
  }
  const byPath = new Map(opts.files.map((f) => [f.rel, f]));
  const upload = m.upload ?? [];
  const bytes = upload.reduce((s, u) => s + (byPath.get(u.path)?.size ?? 0), 0);
  ui.step(`Uploading ${upload.length} new or changed file${upload.length === 1 ? "" : "s"} (${(bytes / (1024 * 1024)).toFixed(1)} MB)${m.deduped ? `, ${m.deduped} unchanged reused` : ""}`);
  await mapLimit(upload, PUT_CONCURRENCY, async (u) => {
    const f = byPath.get(u.path);
    if (!f) throw new Error(`The upload list names ${u.path}, which is not in the build output.`);
    await putWithRetry(u, f.abs, fetchImpl);
  });

  ui.step("Publishing the server code (checks run on OxyPages)");
  let fin;
  for (let attempt = 1; ; attempt++) {
    try {
      fin = await api("/webapps/deploy/prebuilt/finalize", { method: "POST", token: opts.token, headers: { "x-oxy-async": "1" }, body: { project: m.project.id, deployment_id: m.deployment_id } });
      if (fin?.pending && fin.poll_token) fin = await pollFinalize(api, fin, ui, deps.sleep);
      break;
    } catch (e) {
      if (attempt < 3 && e instanceof ApiError && e.body?.retry) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
        continue;
      }
      throw e;
    }
  }
  return { ...fin, project: m.project, created: !!m.created, uploaded: upload.length, deduped: m.deduped ?? 0, skipped: m.skipped ?? [] };
}
