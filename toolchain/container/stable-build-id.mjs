// Stable Next.js build IDs (2026-12-16).
//
// `next build` stamps a random build ID (nanoid) into every page of a static
// export: every .html, every .txt RSC payload, and the _next/static/<id>/
// folder. Two builds of the same commit therefore differ in nearly every
// file, and the deploy re-uploads all of them (oxypages.com: 5,078 of 7,515
// files, about 3 minutes a build).
//
// After the build this swaps the random ID for one derived from the site's
// client code: a hash of everything under _next/static/ (scripts, styles,
// fonts and the build/SSG manifests, with the old ID masked out). So:
//   - same code, same ID: a rebuild or a content-only change (a new blog post,
//     edited text) uploads only the pages that really changed;
//   - any change to the client code gives a new ID, which is what tells an
//     open tab from the previous deploy to do a full reload instead of mixing
//     old and new code (the reason Next.js has a build ID at all).
//
// Only the exact 21-character ID string is replaced, only in text files. If
// anything looks unusual (no ID folder, two different IDs, an ID that is not
// a plain token) the output is left exactly as Next.js wrote it.

import { createHash } from "node:crypto";
import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MANIFESTS = ["_buildManifest.js", "_ssgManifest.js"];
// Text files that can carry the ID. Everything else (images, fonts, wasm) is left alone.
const TEXT_EXT = new Set([".html", ".htm", ".txt", ".rsc", ".js", ".mjs", ".cjs", ".json", ".css", ".xml", ".map", ".webmanifest", ".svg"]);
const MASK = "\u0000OXY_BUILD_ID\u0000";

async function walk(dir, rel = "", out = []) {
  for (const e of await readdir(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) await walk(dir, r, out);
    else if (e.isFile()) out.push(r);
  }
  return out;
}

/** The `_next` folders of an export (`_next`, or `<basePath>/_next` up to three levels down). */
async function nextDirs(outDir, rel = "", depth = 0, out = []) {
  let entries;
  try { entries = await readdir(path.join(outDir, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.name === "_next") out.push(r);
    else if (depth < 3 && !e.name.startsWith(".")) await nextDirs(outDir, r, depth + 1, out);
  }
  return out;
}

/** The build ID: the folder under _next/static that holds the build manifest. null when there is not exactly one. */
export async function findNextBuildId(outDir) {
  const ids = new Set();
  for (const nd of await nextDirs(outDir)) {
    let entries = [];
    try { entries = await readdir(path.join(outDir, nd, "static"), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || !ID_RE.test(e.name)) continue;
      const files = await readdir(path.join(outDir, nd, "static", e.name)).catch(() => []);
      if (MANIFESTS.some((m) => files.includes(m))) ids.add(e.name);
    }
  }
  return ids.size === 1 ? { id: [...ids][0] } : null;
}

/**
 * The stable ID: a hash of every file under the _next/static folders (paths and bytes, the old ID masked).
 * Same length as the old one, never containing "ad" (Next.js avoids it for ad blockers), never equal by chance
 * to a different string in the output (it is a fresh hash).
 */
export async function stableIdFor(outDir, oldId) {
  const h = createHash("sha256");
  for (const nd of (await nextDirs(outDir)).sort()) {
    const base = path.join(outDir, nd, "static");
    let files = [];
    try { files = await walk(base); } catch { continue; }
    // sorted by the MASKED path: the ID folder's own name must not change the order
    const entries = files.map((f) => ({ f, key: f.split(oldId).join(MASK) })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const { f, key } of entries) {
      const buf = await readFile(path.join(base, f));
      h.update(`${nd}/static/${key}\n`);
      h.update(TEXT_EXT.has(path.extname(f).toLowerCase()) ? Buffer.from(buf.toString("latin1").split(oldId).join(MASK), "latin1") : buf);
      h.update("\n");
    }
  }
  const digest = h.digest();
  for (let salt = 0; ; salt++) {
    const id = createHash("sha256").update(digest).update(String(salt)).digest("base64url").slice(0, oldId.length);
    if (!/ad/i.test(id) && id !== oldId) return id;
  }
}

/**
 * Swap the export's random build ID for the stable one. Returns what was done, for the build log:
 * { changed: false, reason } or { changed: true, from, to, files }.
 */
export async function stabilizeNextBuildId(outDir) {
  const found = await findNextBuildId(outDir);
  if (!found) return { changed: false, reason: "no single Next.js build ID found" };
  const from = found.id;
  const to = await stableIdFor(outDir, from);
  const files = await walk(outDir);
  let rewritten = 0;
  for (const f of files) {
    if (!TEXT_EXT.has(path.extname(f).toLowerCase())) continue;
    const abs = path.join(outDir, f);
    const text = (await readFile(abs)).toString("latin1");
    if (!text.includes(from)) continue;
    await writeFile(abs, Buffer.from(text.split(from).join(to), "latin1"));
    rewritten++;
  }
  // Folders and files named after the ID (_next/static/<id>/, _next/<id>/, _next/data/<id>/), deepest first.
  const named = [];
  async function collect(rel) {
    for (const e of await readdir(path.join(outDir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await collect(r);
      if (e.name.includes(from)) named.push(r);
    }
  }
  await collect("");
  named.sort((a, b) => b.split("/").length - a.split("/").length);
  for (const r of named) {
    const dir = path.dirname(r);
    await rename(path.join(outDir, r), path.join(outDir, dir, path.basename(r).split(from).join(to)));
  }
  return { changed: true, from, to, files: rewritten, renamed: named.length };
}
