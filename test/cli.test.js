import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { inflateRawSync } from "node:zlib";
import { crc32, makeZip } from "../src/zip.js";
import { detectFramework, findOutput, listFiles, prepare } from "../src/project.js";

const tmp = () => mkdtempSync(join(tmpdir(), "oxycli-"));
const put = (root, rel, body = "x") => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), body);
};

/** Read back our own zip (central directory walk) - no dependencies. */
function unzip(buf) {
  const out = {};
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let p = buf.readUInt32LE(end + 16);
  const n = buf.readUInt16LE(end + 10);
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const dataStart = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const raw = buf.subarray(dataStart, dataStart + csize);
    out[name] = method === 8 ? inflateRawSync(raw) : raw;
    p += 46 + nameLen;
  }
  return out;
}

test("crc32 known value", () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
});

test("zip round trip (stored and deflated)", () => {
  const big = Buffer.from("<p>hello</p>".repeat(500));
  const tiny = Buffer.from([1, 2, 3]);
  const z = makeZip([
    { rel: "index.html", data: big },
    { rel: "a/b/ü.bin", data: tiny },
  ]);
  const files = unzip(z);
  assert.deepEqual(files["index.html"], big);
  assert.deepEqual(files["a/b/ü.bin"], tiny);
});

test("zip is readable by the system unzip", { skip: process.platform === "win32" }, () => {
  const d = tmp();
  writeFileSync(join(d, "t.zip"), makeZip([{ rel: "index.html", data: Buffer.from("<h1>x</h1>") }]));
  const r = execFileSync("unzip", ["-t", join(d, "t.zip")], { encoding: "utf8" });
  assert.match(r, /No errors/);
});

test("listFiles skips junk, secrets, dot folders and root package files", () => {
  const d = tmp();
  for (const f of ["index.html", "css/a.css", ".env", ".env.local", "app.js.map", "node_modules/x/i.js", ".git/HEAD", ".DS_Store", "package.json", "sub/package.json", ".well-known/security.txt", ".hidden/x.html"]) put(d, f);
  const rels = listFiles(d, { isProjectRoot: true }).map((f) => f.rel);
  assert.deepEqual(rels, [".well-known/security.txt", "css/a.css", "index.html", "sub/package.json"]);
});

test("framework detection and output folders", () => {
  assert.equal(detectFramework({ devDependencies: { vite: "5" } }).name, "Vite");
  assert.equal(detectFramework({ dependencies: { next: "15", react: "19" } }).name, "Next.js");
  assert.equal(detectFramework({ dependencies: { "react-scripts": "5" } }).name, "Create React App");
  assert.equal(detectFramework({}), null);
  const d = tmp();
  put(d, "build/index.html", "<p>");
  assert.equal(findOutput(d, detectFramework({ dependencies: { "react-scripts": "5" } })), "build");
  const a = tmp();
  put(a, "dist/my-app/browser/index.html", "<p>");
  assert.equal(findOutput(a, { name: "Angular", outputs: ["dist"] }), "dist/my-app/browser");
});

test("prepare: plain folder uploads as is; build script runs and finds dist", () => {
  const plain = tmp();
  put(plain, "index.html", "<p>");
  assert.equal(prepare(plain, { build: true }, () => {}).label, ".");

  const proj = tmp();
  put(proj, "package.json", JSON.stringify({ scripts: { build: "node build.js" }, devDependencies: { vite: "5" } }));
  put(proj, "build.js", "require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/index.html','<h1>built</h1>')");
  mkdirSync(join(proj, "node_modules")); // skip install
  const r = prepare(proj, { build: true, quiet: true }, () => {});
  assert.equal(r.label, "dist");
  assert.equal(r.built, true);
  assert.equal(readFileSync(join(r.dir, "index.html"), "utf8"), "<h1>built</h1>");
});

test("prepare: a failing build stops the deploy", () => {
  const proj = tmp();
  put(proj, "package.json", JSON.stringify({ scripts: { build: "node -e \"process.exit(3)\"" } }));
  mkdirSync(join(proj, "node_modules"));
  assert.throws(() => prepare(proj, { build: true, quiet: true }, () => {}), /failed \(exit code 3\)/);
});

test("--project on an uploaded-HTML project, older API without the changed-files route: ZIP to /v1/sites/:id/deployments", async () => {
  const { deploy } = await import("../src/deploy.js");
  const root = tmp();
  put(root, "index.html", "<h1>report</h1>");
  put(root, "shots/1.png", "png");
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", body: init.body });
    if (String(url).endsWith("/v1/sites")) {
      return new Response(JSON.stringify({ ok: true, sites: [{ id: "site-1", subdomain: "cylasbeatrice", name: "Wedding Fun Report", kind: "static", git: false, url: "https://cylasbeatrice.myoxypages.com" }] }), { status: 200 });
    }
    if (String(url).endsWith("/webapps/deploy/manifest")) return new Response("404 Not Found", { status: 404 });
    return new Response(JSON.stringify({ ok: true, deployment_number: 1, url: "https://cylasbeatrice.myoxypages.com" }), { status: 200 });
  };
  const ui = { log() {}, step() {}, ok() {}, warn() {}, bold: (s) => s, dim: (s) => s };
  try {
    const out = await deploy({ dir: root, project: "cylasbeatrice", token: "oxy_test", build: false, json: true }, ui);
    assert.equal(out.url, "https://cylasbeatrice.myoxypages.com");
    assert.equal(out.deployment_number, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
  const post = calls.filter((c) => c.method === "POST").at(-1);
  assert.ok(post.url.endsWith("/v1/sites/site-1/deployments"), post.url);
  assert.ok(post.body instanceof FormData && post.body.get("zip") instanceof Blob);
  assert.ok(!calls.some((c) => c.url.endsWith("/webapps/deploy")));
  assert.equal(JSON.parse(readFileSync(join(root, ".oxypages", "project.json"), "utf8")).projectId, "site-1");
});

// ---- changed-files deploys (2026-12-09) ----------------------------------------
import { deployChanged, manifestEntries, routeMissing } from "../src/changed.js";
import { ApiError } from "../src/api.js";
import { canDeployChanged } from "../src/deploy.js";

const quietUi = { step() {}, log() {}, ok() {}, warn() {}, bold: (s) => s, dim: (s) => s };

test("manifest entries carry path, size and the file's sha256", () => {
  const root = tmp();
  put(root, "index.html", "<h1>hi</h1>");
  const [e] = manifestEntries(listFiles(root));
  assert.equal(e.path, "index.html");
  assert.equal(e.size, 11);
  assert.match(e.sha256, /^[0-9a-f]{64}$/);
});

test("only the files the server asks for are uploaded, then the deployment is finalized", async () => {
  const root = tmp();
  put(root, "index.html", "<h1>v2</h1>");
  put(root, "assets/app.js", "console.log(1)");
  put(root, "assets/logo.png", "png");
  const calls = [];
  const puts = [];
  const api = async (path, { body }) => {
    calls.push({ path, body });
    if (path === "/webapps/deploy/manifest") {
      return { ok: true, deployment_id: "d1", deduped: 2, created: true, project: { id: "p1", name: "site", subdomain: "site" }, upload: [{ path: "index.html", method: "PUT", url: "https://r2/put/index", headers: { "Content-Type": "text/html; charset=utf-8" } }] };
    }
    return { ok: true, url: "https://site.myoxypages.com", deployment_number: 3, warnings: [] };
  };
  const fetchImpl = async (url, init) => {
    puts.push({ url, init });
    return { ok: true, status: 200 };
  };
  const res = await deployChanged({ files: listFiles(root), token: "oxy_x", project: null, name: "site", spa: true }, quietUi, { api, fetch: fetchImpl });
  assert.equal(puts.length, 1);
  assert.equal(puts[0].url, "https://r2/put/index");
  assert.equal(puts[0].init.headers["Content-Type"], "text/html; charset=utf-8");
  assert.equal(String(puts[0].init.body), "<h1>v2</h1>");
  assert.equal(calls[0].body.files.length, 3);
  assert.equal(calls[0].body.name, "site");
  assert.deepEqual(calls[1], { path: "/webapps/deploy/finalize", body: { project: "p1", deployment_id: "d1", spa: true } });
  assert.equal(res.url, "https://site.myoxypages.com");
  assert.equal(res.created, true);
  assert.equal(res.uploaded, 1);
  assert.equal(res.deduped, 2);
});

test("an API without the route (plain-text 404) means fall back to the ZIP upload", async () => {
  const root = tmp();
  put(root, "index.html");
  const api = async () => {
    throw new ApiError("404 Not Found", 404, null, null);
  };
  assert.equal(await deployChanged({ files: listFiles(root), token: "t" }, quietUi, { api, fetch: async () => ({ ok: true }) }), null);
  assert.equal(routeMissing(new ApiError("Project not found.", 404, null, { ok: false, error: "Project not found." })), false);
});

test("a refusal from the API is not swallowed", async () => {
  const root = tmp();
  put(root, "index.html");
  const api = async () => {
    throw new ApiError("too big", 413, null, { ok: false, error: "too big" });
  };
  await assert.rejects(deployChanged({ files: listFiles(root), token: "t" }, quietUi, { api }), /too big/);
});

test("changed-files deploys need index.html at the top and no custom root", () => {
  assert.equal(canDeployChanged([{ rel: "index.html" }], {}), true);
  assert.equal(canDeployChanged([{ rel: "about.html" }], {}), false);
  assert.equal(canDeployChanged([{ rel: "index.html" }], { root: "about.html" }), false);
});

test("--project on an existing project: changed-files manifest, PUTs, finalize, link written", async () => {
  const { deploy } = await import("../src/deploy.js");
  const root = tmp();
  put(root, "index.html", "<h1>report</h1>");
  put(root, "shots/1.png", "png");
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || "GET", body: init.body });
    if (u.endsWith("/v1/sites")) return new Response(JSON.stringify({ ok: true, sites: [{ id: "site-1", subdomain: "cylasbeatrice", name: "Report", kind: "static", git: false }] }), { status: 200 });
    if (u.endsWith("/webapps/deploy/manifest")) {
      const body = JSON.parse(init.body);
      assert.equal(body.project, "site-1");
      return new Response(JSON.stringify({ ok: true, deployment_id: "d9", deduped: 1, created: false, project: { id: "site-1", name: "Report", subdomain: "cylasbeatrice" }, upload: [{ path: "index.html", method: "PUT", url: "https://r2.example/put", headers: { "Content-Type": "text/html; charset=utf-8" } }] }), { status: 200 });
    }
    if (u === "https://r2.example/put") return new Response("", { status: 200 });
    if (u.endsWith("/webapps/deploy/finalize")) return new Response(JSON.stringify({ ok: true, deployment_number: 4, url: "https://cylasbeatrice.myoxypages.com", warnings: [] }), { status: 200 });
    return new Response("unexpected", { status: 500 });
  };
  try {
    const out = await deploy({ dir: root, project: "cylasbeatrice", token: "oxy_test", build: false, json: true }, quietUi);
    assert.equal(out.deployment_number, 4);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls.filter((c) => c.url === "https://r2.example/put").length, 1);
  assert.ok(!calls.some((c) => c.url.endsWith("/v1/sites/site-1/deployments")));
  assert.equal(JSON.parse(readFileSync(join(root, ".oxypages", "project.json"), "utf8")).projectId, "site-1");
});

// ---- project config file (oxypages.json / vercel.json / netlify.toml, 2026-12-09)
import { buildFromConfig, findProjectConfig, withConfigFile } from "../src/project-config.js";

test("project config: build settings from each file, precedence, and the file rides with the output", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  assert.deepEqual(buildFromConfig("oxypages.json", JSON.stringify({ build: { command: "vite build", outputDirectory: "./dist/" } })), { buildCommand: "vite build", output: "dist" });
  assert.deepEqual(buildFromConfig("vercel.json", JSON.stringify({ buildCommand: "npm run build", outputDirectory: "../x" })), { buildCommand: "npm run build" });
  assert.deepEqual(buildFromConfig("netlify.toml", '[build]\n  command = "hugo"\n  publish = "public" # out\n[[redirects]]\n  from = "/a"'), { buildCommand: "hugo", output: "public" });
  assert.deepEqual(buildFromConfig("oxypages.json", "{ bad"), {});

  const dir = mkdtempSync(join(tmpdir(), "oxy-cli-cfg-"));
  writeFileSync(join(dir, "netlify.toml"), "[build]");
  writeFileSync(join(dir, "vercel.json"), "{}");
  const cfg = findProjectConfig(dir);
  assert.equal(cfg.name, "vercel.json");
  const files = [{ rel: "index.html", abs: "/x/index.html", size: 1 }];
  assert.deepEqual(withConfigFile(files, cfg, false).map((f) => f.rel), ["index.html", "vercel.json"]);
  assert.equal(withConfigFile(files, cfg, true), files, "the root itself is the output: already listed");
  assert.equal(withConfigFile([...files, { rel: "oxypages.json", abs: "/x/o", size: 1 }], cfg, false).length, 2, "the output's own config wins");
});

test("oxypages build records the output; --prebuilt uses it and never builds", async () => {
  const { buildProject, prebuiltOutput, readBuildMarker } = await import("../src/build.js");
  const root = tmp();
  put(root, "package.json", JSON.stringify({ name: "x", scripts: { build: "node build.mjs" }, devDependencies: { astro: "5" } }));
  put(root, "build.mjs", `import {mkdirSync,writeFileSync} from "node:fs"; mkdirSync("site",{recursive:true}); writeFileSync("site/index.html","<h1>v1</h1>");`);
  put(root, "oxypages.json", JSON.stringify({ build: { command: "node build.mjs", outputDirectory: "site" }, git: { deploymentEnabled: false } }));
  mkdirSync(join(root, "node_modules"), { recursive: true });
  const logs = [];
  const built = buildProject(root, { install: false, quiet: true }, (s) => logs.push(s));
  assert.equal(built.output, "site");
  assert.equal(built.configName, "oxypages.json");
  assert.equal(readBuildMarker(root).output, "site");
  assert.ok(logs.some((l) => l.includes("node build.mjs")));
  // --prebuilt: the recorded folder, no warning while the config is unchanged.
  const pre = prebuiltOutput(root, {});
  assert.equal(pre.output, "site");
  assert.equal(pre.warning, undefined);
  // The config changed since the build: a warning, still the recorded folder.
  put(root, "oxypages.json", JSON.stringify({ build: { command: "node build.mjs", outputDirectory: "site" }, spa: true }));
  assert.match(prebuiltOutput(root, {}).warning, /changed since/);
  // --output wins; a missing folder is a clear error.
  put(root, "other/index.html", "<p>o</p>");
  assert.equal(prebuiltOutput(root, { output: "other" }).output, "other");
  assert.throws(() => prebuiltOutput(root, { output: "nope" }), /does not exist/);
});

test("--prebuilt with no build output says to run oxypages build", async () => {
  const { prebuiltOutput } = await import("../src/build.js");
  const root = tmp();
  put(root, "package.json", JSON.stringify({ name: "y", scripts: { build: "vite build" } }));
  assert.throws(() => prebuiltOutput(root, {}), /oxypages build/);
  // The config's output folder counts when it exists (built by CI, say).
  put(root, "vercel.json", JSON.stringify({ outputDirectory: "dist" }));
  put(root, "dist/index.html", "<h1>ci</h1>");
  assert.equal(prebuiltOutput(root, {}).output, "dist");
});

test("deploy --prebuilt uploads the recorded output and runs no build", async () => {
  const { deploy } = await import("../src/deploy.js");
  const root = tmp();
  put(root, "package.json", JSON.stringify({ name: "z", scripts: { build: "exit 7" } }));
  put(root, ".oxypages/output.json", JSON.stringify({ output: "dist", framework: null, configFile: null, configSha: null }));
  put(root, "dist/index.html", "<h1>prebuilt</h1>");
  const seen = [];
  const quiet = { log: () => {}, step: (s) => seen.push(s), ok: () => {}, warn: () => {}, bold: (s) => s, dim: (s) => s };
  // No token: the temporary path zips the prebuilt folder; a build would have failed with exit 7.
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, url: "https://unclaimed-x.myoxypages.com", claim_url: "https://app.oxypages.com/claim/x", expires_at: new Date(Date.now() + 1800e3).toISOString() }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    await deploy({ dir: root, temporary: true, prebuilt: true, json: true }, quiet);
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.ok(seen.some((s) => s.includes("dist/")), seen.join(" | "));
});
