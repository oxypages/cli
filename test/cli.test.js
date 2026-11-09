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
