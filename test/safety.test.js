// What a deploy may take from a folder, and what a cloned repository may not decide (2026-12-22).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { listFiles, prepare } from "../src/project.js";
import { listSourceFiles } from "../src/source.js";
import { prebuiltOutput } from "../src/build.js";
import { browserCommand } from "../src/login.js";
import { linkUrl } from "../src/config.js";
import { deploy } from "../src/deploy.js";

const tmp = () => mkdtempSync(join(tmpdir(), "oxycli-"));
const put = (root, rel, body = "x") => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), body);
};
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
const noWindows = { skip: process.platform === "win32" };

/** Runs fn as on a computer without git. */
function withoutGit(fn) {
  const path = process.env.PATH;
  process.env.PATH = tmp();
  try {
    return fn();
  } finally {
    process.env.PATH = path;
  }
}

const site = (d) => {
  const leftOut = [];
  return { files: listFiles(d, { isProjectRoot: true, leftOut }).map((f) => f.rel), leftOut: leftOut.sort() };
};

function plainSite() {
  const d = tmp();
  put(d, ".gitignore", "keys/\nusers.csv\n");
  for (const f of ["index.html", "keys/service-account.json", "keys/deep/a.txt", "users.csv", "data/users.csv", "data/ok.csv"]) put(d, f);
  return d;
}

test("a plain folder: files .gitignore hides are left out, with git, without git and outside a repository", () => {
  const want = { files: ["data/ok.csv", "index.html"], leftOut: ["data/users.csv", "keys/deep/a.txt", "keys/service-account.json", "users.csv"] };
  const d = plainSite();
  assert.deepEqual(site(d), want, "no repository");
  git(d, "init", "-q");
  assert.deepEqual(site(d), want, "git");
  assert.deepEqual(withoutGit(() => site(d)), want, "a repository, git not installed");
  assert.deepEqual(listFiles(d, { isProjectRoot: true, includeIgnored: true }).length, 6);
});

test("a file committed on purpose is uploaded although .gitignore names it; a nested repository's own rules count", () => {
  const d = plainSite();
  git(d, "init", "-q");
  git(d, "add", "-f", "users.csv");
  put(d, "theme/.gitignore", "private.txt\n");
  put(d, "theme/private.txt");
  put(d, "theme/style.css");
  git(join(d, "theme"), "init", "-q");
  const r = site(d);
  assert.deepEqual(r.files, ["data/ok.csv", "index.html", "theme/style.css", "users.csv"]);
  assert.ok(r.leftOut.includes("theme/private.txt"));
});

test("a build output folder uploads in full, ignored or not", () => {
  const d = tmp();
  put(d, ".gitignore", "dist/\n*.csv\n");
  put(d, "dist/index.html");
  put(d, "dist/data.csv");
  git(d, "init", "-q");
  assert.deepEqual(listFiles(join(d, "dist")).map((f) => f.rel), ["data.csv", "index.html"]);
  // `oxypages dist`: the ignored folder is the one that was asked for.
  assert.deepEqual(site(join(d, "dist")), { files: ["data.csv", "index.html"], leftOut: [] });
  assert.deepEqual(withoutGit(() => site(join(d, "dist"))), { files: ["data.csv", "index.html"], leftOut: [] });
});

test("source upload: the repository's .gitignore above the app folder counts, with and without git", () => {
  const d = tmp();
  put(d, ".gitignore", "service-account.json\nconfig/\n/apps/web/gen\n");
  for (const f of ["package.json", "app/page.tsx", "service-account.json", "config/prod.json", "gen/a.ts", "lib/gen/b.ts"]) put(d, `apps/web/${f}`);
  git(d, "init", "-q");
  const web = join(d, "apps/web");
  const want = ["app/page.tsx", "lib/gen/b.ts", "package.json"];
  assert.deepEqual(listSourceFiles(web).map((f) => f.rel), want);
  assert.deepEqual(withoutGit(() => listSourceFiles(web)).map((f) => f.rel), want);
  assert.equal(listSourceFiles(web, { includeIgnored: true }).length, 6);
});

/** Runs a temporary deploy against a stub API; returns the result, what was said and the ZIP's bytes. */
async function deployTemp(dir, opts = {}) {
  const lines = [];
  const say = (s = "") => lines.push(String(s));
  const ui = { log: say, step: say, ok: say, warn: say, bold: (s) => s, dim: (s) => s };
  const real = globalThis.fetch;
  let zip = null;
  globalThis.fetch = async (_url, init) => {
    zip = Buffer.from(await init.body.get("file").arrayBuffer()).toString("latin1");
    return new Response(JSON.stringify({ ok: true, url: "https://x.myoxypages.com", claim_url: "https://c", expires_at: null, warnings: ["one"] }), { status: 200 });
  };
  try {
    return { result: await deploy({ dir, temporary: true, build: true, ...opts }, ui), lines, zip };
  } finally {
    globalThis.fetch = real;
  }
}

test("deploy says how many files were left out and how to include them, on the terminal and in --json", async () => {
  const d = plainSite();
  const said = await deployTemp(d);
  const line = "Left out 4 files that .gitignore hides (data/users.csv, keys/deep/a.txt, keys/service-account.json, ...). To upload them too, add --include-ignored.";
  assert.ok(said.lines.includes(line), said.lines.join("\n"));
  assert.ok(!said.zip.includes("users.csv"));
  const json = await deployTemp(d, { json: true });
  assert.deepEqual(json.result.warnings, ["one", line]);
  const all = await deployTemp(d, { includeIgnored: true, json: true });
  assert.deepEqual(all.result.warnings, ["one"]);
  assert.ok(all.zip.includes("users.csv"));
});

test("deploy stops when .gitignore hides the page itself", async () => {
  const d = tmp();
  put(d, ".gitignore", "*.html\n");
  put(d, "index.html");
  await assert.rejects(deployTemp(d), /\.gitignore hides index\.html[\s\S]*--include-ignored/);
  put(d, ".gitignore", "/index.html\n");
  put(d, "about.html");
  await assert.rejects(deployTemp(d), /\.gitignore hides index\.html/);
  assert.ok((await deployTemp(d, { includeIgnored: true })).zip.includes("index.html"));
});

test("deploy refuses a plain folder with a private key file; example keys in a page's data are fine", async () => {
  const d = tmp();
  put(d, "index.html");
  put(d, "docs/example.json", JSON.stringify({ private_key: "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n" }));
  await deployTemp(d);
  put(d, "conf/google.json", JSON.stringify({ type: "service_account", private_key: `-----BEGIN PRIVATE KEY-----\n${"A1b2".repeat(16)}\n-----END PRIVATE KEY-----\n` }, null, 2));
  await assert.rejects(deployTemp(d), /conf\/google\.json holds a private key/);
  await assert.rejects(deployTemp(d, { includeIgnored: true }), /holds a private key/);
});

test("--prebuilt: a marker in the repository can't point outside the project, by path or by symlink", noWindows, () => {
  const d = tmp();
  put(d, "outside/private.json");
  put(d, "outside/index.html");
  put(d, "app/package.json", "{}");
  const app = join(d, "app");
  const marker = (m) => put(app, ".oxypages/output.json", JSON.stringify(m));
  marker({ output: "../outside" });
  assert.throws(() => prebuiltOutput(app, {}), /outside this project[\s\S]*--output \.\.\/outside/);
  marker({ output: join(d, "outside") });
  assert.throws(() => prebuiltOutput(app, {}), /outside this project/);
  symlinkSync("../outside", join(app, "dist"));
  marker({ output: "dist" });
  assert.throws(() => prebuiltOutput(app, {}), /outside this project/);
  put(app, "..build/index.html");
  marker({ output: "..build" });
  assert.equal(prebuiltOutput(app, {}).output, "..build");
  marker({ output: "..build", ssr: true });
  assert.throws(() => prebuiltOutput(app, {}), /not valid/);
  // A folder the person typed is their choice.
  assert.equal(prebuiltOutput(app, { output: "../outside" }).output, "../outside");
  // --no-build runs nothing from the repository either.
  put(app, "package.json", JSON.stringify({ scripts: { build: "true" } }));
  assert.throws(() => prepare(app, { build: false }, () => {}), /points outside this project/);
});

test("install and build commands don't see OXYPAGES_TOKEN", () => {
  const d = tmp();
  put(d, "package.json", JSON.stringify({ scripts: { build: "node build.js" } }));
  put(d, "build.js", "require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/index.html', String(process.env.OXYPAGES_TOKEN) + process.env.OXY_TEST_KEEP)");
  mkdirSync(join(d, "node_modules"));
  process.env.OXYPAGES_TOKEN = "oxy_secret";
  process.env.OXY_TEST_KEEP = "-kept";
  try {
    prepare(d, { build: true, quiet: true }, () => {});
    assert.equal(process.env.OXYPAGES_TOKEN, "oxy_secret", "the CLI itself still has it");
  } finally {
    delete process.env.OXYPAGES_TOKEN;
    delete process.env.OXY_TEST_KEEP;
  }
  assert.equal(readFileSync(join(d, "dist/index.html"), "utf8"), "undefined-kept");
});

test("open: only an https address from the project file, never a file or a command", () => {
  assert.equal(linkUrl({ url: "https://shop.example.com" }), "https://shop.example.com");
  assert.equal(linkUrl({ url: "./Evil.app" }), null);
  assert.equal(linkUrl({ url: "file:///Applications/Evil.app", subdomain: "shop" }), "https://shop.myoxypages.com");
  assert.equal(linkUrl({ url: "javascript:alert(1)", subdomain: "x/../y" }), null);
  assert.equal(linkUrl({ subdomain: "shop" }), "https://shop.myoxypages.com");
  assert.equal(linkUrl(null), null);
  assert.equal(browserCommand("./Evil.app", "darwin"), null);
  assert.equal(browserCommand("-a Calculator", "darwin"), null);
  assert.deepEqual(browserCommand("https://a.test/x?b=1&c=2", "win32", { SystemRoot: "D:\\Win" }), ["D:\\Win\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler", "https://a.test/x?b=1&c=2"]]);
  assert.deepEqual(browserCommand("https://a.test/x?b=1&c=2", "linux"), ["xdg-open", ["https://a.test/x?b=1&c=2"]]);
});
