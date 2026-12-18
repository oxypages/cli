// `oxypages build` for server-rendered Next.js + `--prebuilt` (2026-12-19). No network, no build:
// the vendored toolchain, project detection, local variables, the output walk, the upload
// calls (stubbed api/fetch) and the refusals before any upload.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolchainId, vendoredToolchain, TOOLCHAIN_SRC } from "../src/toolchain.js";
import { usesServerToolchain, environmentProblem, parseDotenv, localValues, systemEnvFor, sliceForProject, outputFiles, configSaysExport } from "../src/ssr-build.js";
import { deployPrebuiltSsr } from "../src/prebuilt-ssr.js";
import { deploy } from "../src/deploy.js";
import { ApiError } from "../src/api.js";

const tmp = () => mkdtempSync(join(tmpdir(), "oxycli-ssr-"));
const put = (root, rel, body = "x") => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), body);
};

test("vendored toolchain: intact, pinned, and its id is the builder's function", () => {
  const info = vendoredToolchain();
  assert.match(info.id, /^tc1-[0-9a-f]{16}$/);
  assert.equal(info.format, 1);
  assert.match(info.opennext, /^\d+\.\d+\.\d+$/);
  assert.ok(info.files.includes("container/next-ssr.mjs") && info.files.includes("container/build.mjs"));
  // npm drops files named .npmrc from a package: the copy keeps it under another name.
  assert.ok(existsSync(join(TOOLCHAIN_SRC, "container/oxy-ssr/npmrc.txt")));
  // Same bytes in the same order -> same id; one byte more -> another id (so the API's lock holds).
  const files = { "a.mjs": Buffer.from("a"), "b/c.mjs": Buffer.from("bc") };
  const id = toolchainId((f) => files[f], Object.keys(files));
  assert.equal(id, toolchainId((f) => files[f], Object.keys(files)));
  assert.notEqual(id, toolchainId((f) => (f === "a.mjs" ? Buffer.from("a ") : files[f]), Object.keys(files)));
});

test("project detection: Next.js without output: 'export' uses the server toolchain", () => {
  const a = tmp();
  put(a, "package.json", JSON.stringify({ dependencies: { next: "16.5.2", react: "19" } }));
  assert.equal(usesServerToolchain(a), true);
  put(a, "next.config.ts", "export default { output: 'export' }");
  assert.equal(usesServerToolchain(a), false);
  put(a, "next.config.ts", "export default { images: { unoptimized: true } }");
  assert.equal(usesServerToolchain(a), true);
  const b = tmp();
  put(b, "package.json", JSON.stringify({ dependencies: { vite: "6" } }));
  assert.equal(usesServerToolchain(b), false);
  assert.equal(configSaysExport(`output: "export"`), true);
  assert.equal(configSaysExport(`output: "standalone"`), false);
});

test("environment: Windows and unsupported Node majors are refused up front", () => {
  assert.match(environmentProblem({ platform: "win32", node: "22.1.0" }), /WSL/);
  assert.match(environmentProblem({ platform: "linux", node: "18.20.0" }), /Node\.js 20, 22 or 24.*18\.20\.0/);
  assert.equal(environmentProblem({ platform: "darwin", node: "22.11.0" }) ?? null, null);
  assert.equal(environmentProblem({ platform: "linux", node: "24.0.0" }) ?? null, null);
});

test("variables: names from OxyPages, values from this computer in Next's production order", () => {
  assert.deepEqual(parseDotenv('A=1\nexport B="two words"\n# c\nC=3 # note\nD=\'x\\ny\'\nE="l1\\nl2"\nbad line'), { A: "1", B: "two words", C: "3", D: "x\\ny", E: "l1\nl2" });
  const r = tmp();
  put(r, ".env", "API_URL=from-env\nNEXT_PUBLIC_SITE=env\nDB=env");
  put(r, ".env.production", "API_URL=from-production");
  put(r, ".env.local", "DB=local");
  const v = localValues(["API_URL", "NEXT_PUBLIC_SITE", "DB", "SECRET_KEY", "NEXT_PUBLIC_MISSING"], r, { NEXT_PUBLIC_SITE: "shell" });
  assert.deepEqual(v.buildEnv, { API_URL: "from-production", NEXT_PUBLIC_SITE: "shell", DB: "local" });
  assert.deepEqual(v.missing, ["SECRET_KEY", "NEXT_PUBLIC_MISSING"]);
  assert.deepEqual(v.missingPublic, ["NEXT_PUBLIC_MISSING"]);
});

test("system variables match a production Git build's names, with public copies", () => {
  const s = systemEnvFor({ host: "app.myoxypages.com", sha: "abc", branch: "main" });
  assert.equal(s.system.OXY_ENV, "production");
  assert.equal(s.system.OXY_URL, "app.myoxypages.com");
  assert.equal(s.system.OXY_GIT_COMMIT_SHA, "abc");
  assert.equal(s.publicCopies.NEXT_PUBLIC_OXY_URL, "app.myoxypages.com");
  assert.equal(s.publicCopies.VITE_OXY_ENV, "production");
  assert.equal(systemEnvFor({}).system.OXY_URL, undefined);
});

test("a sub-folder app without workspaces copies its folder and the top-level files only", () => {
  const r = tmp();
  put(r, "package.json", JSON.stringify({ name: "root" }));
  const files = ["package.json", "package-lock.json", "apps/web/package.json", "apps/web/app/page.tsx", "apps/other/x.ts", "docs/a.md"];
  assert.deepEqual(sliceForProject(files, "apps/web", r), ["package.json", "package-lock.json", "apps/web/package.json", "apps/web/app/page.tsx"]);
  put(r, "package.json", JSON.stringify({ workspaces: ["apps/*"] }));
  assert.deepEqual(sliceForProject(files, "apps/web", r), files);
  assert.deepEqual(sliceForProject(files, "", r), files);
});

test("output walk includes the .oxypages/ssr server build, sorted posix paths", () => {
  const d = tmp();
  put(d, "index.html", "<p>");
  put(d, ".oxypages/ssr/worker/meta.json", "{}");
  put(d, "_next/static/a.js", "1");
  assert.deepEqual(outputFiles(d).map((f) => f.rel), [".oxypages/ssr/worker/meta.json", "_next/static/a.js", "index.html"]);
});

function fakeApi(responses) {
  const calls = [];
  const api = async (path, opts) => {
    calls.push({ path, opts });
    const r = responses[path];
    if (r instanceof Error) throw r;
    return typeof r === "function" ? r(opts) : r;
  };
  return { api, calls };
}
const ui = { step() {}, log() {} };

test("deployPrebuiltSsr: manifest with the build record, PUTs only what the server asks for, async finalize", async () => {
  const d = tmp();
  put(d, "index.html", "<p>");
  put(d, ".oxypages/ssr/worker/meta.json", "{}");
  const files = outputFiles(d);
  const { api, calls } = fakeApi({
    "/webapps/deploy/prebuilt/manifest": { deployment_id: "dep1", project: { id: "s1", subdomain: "x" }, created: true, upload: [{ path: "index.html", url: "https://r2.test/put", headers: {} }], deduped: 1 },
    "/webapps/deploy/prebuilt/finalize": { ok: true, url: "https://x.myoxypages.com", deployment_number: 4 },
  });
  const puts = [];
  const r = await deployPrebuiltSsr({ files, buildInfo: { format: 1, toolchain: "tc1-x" }, token: "oxy_t", name: "app" }, ui, {
    api,
    hash: (p) => p,
    fetch: async (url, init) => {
      puts.push([url, init.method]);
      return new Response("", { status: 200 });
    },
  });
  const m = calls[0].opts.body;
  assert.equal(calls[0].path, "/webapps/deploy/prebuilt/manifest");
  assert.deepEqual(m.build_info, { format: 1, toolchain: "tc1-x" });
  assert.equal(m.name, "app");
  assert.equal(m.environment, "production");
  assert.deepEqual(m.files.map((f) => f.path), [".oxypages/ssr/worker/meta.json", "index.html"]);
  assert.deepEqual(puts, [["https://r2.test/put", "PUT"]]);
  assert.equal(calls[1].path, "/webapps/deploy/prebuilt/finalize");
  assert.equal(calls[1].opts.headers["x-oxy-async"], "1");
  assert.deepEqual(calls[1].opts.body, { project: "s1", deployment_id: "dep1" });
  assert.equal(r.url, "https://x.myoxypages.com");
  assert.equal(r.created, true);
  assert.equal(r.uploaded, 1);
});

test("deployPrebuiltSsr: the server's refusal (toolchain lock) comes through as is; an old API says update", async () => {
  const lock = new ApiError("This build was made with an older OxyPages build toolchain that is no longer supported. Run  npx oxypages@latest build  again and deploy that.", 409, { ok: false, code: "prebuilt_toolchain" });
  const a = fakeApi({ "/webapps/deploy/prebuilt/manifest": lock });
  await assert.rejects(deployPrebuiltSsr({ files: [], buildInfo: {}, token: "t" }, ui, { api: a.api, hash: () => "h" }), /npx oxypages@latest build/);
  assert.equal(a.calls.length, 1);
  const b = fakeApi({ "/webapps/deploy/prebuilt/manifest": new ApiError("Not Found", 404, null) });
  await assert.rejects(deployPrebuiltSsr({ files: [], buildInfo: {}, token: "t" }, ui, { api: b.api, hash: () => "h" }), /Update the CLI/);
});

test("deploy --prebuilt of a server build needs an account and the build record", async () => {
  const r = tmp();
  put(r, "package.json", JSON.stringify({ name: "app", dependencies: { next: "16.5.2" } }));
  put(r, ".oxypages/output/files/.oxypages/ssr/worker/meta.json", "{}");
  put(r, ".oxypages/output/files/index.html", "<p>");
  put(r, ".oxypages/output.json", JSON.stringify({ output: ".oxypages/output/files", framework: "Next.js", ssr: true, toolchain: "tc1-x" }));
  const env = { ...process.env };
  process.env.OXYPAGES_TOKEN = "";
  process.env.OXYPAGES_CONFIG_DIR = tmp();
  try {
    await assert.rejects(deploy({ dir: r, prebuilt: true, temporary: true }, { ...ui, warn() {} }), /deploys to an account/);
    await assert.rejects(deploy({ dir: r, prebuilt: true, token: "oxy_test" }, { ...ui, warn() {} }), /build-info\.json\) is missing/);
  } finally {
    process.env = env;
  }
});
