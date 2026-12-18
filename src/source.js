import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { readPackageJson } from "./project.js";

/**
 * SOURCE UPLOADS (2026-12-19): a Next.js app that needs a server is not built here. Its
 * SOURCE is packed (.gitignore honoured), uploaded, and OxyPages' builder builds it the way
 * it builds a GitHub push - plain `vercel deploy`. src/source-deploy.js does the talking.
 */

/* --------------------------------------------------------- does it need a server? */

const NEXT_CONFIGS = ["next.config.js", "next.config.mjs", "next.config.cjs", "next.config.ts", "next.config.mts"];

/** The output: "export" setting, read as text (next.config is code; we never run it). */
export function hasStaticExport(configText) {
  const code = configText.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  return /\boutput\s*:\s*["'`]export["'`]/.test(code);
}

/**
 * True for a Next.js app that needs a server: `next` in package.json and no
 * output: "export" in next.config. OxyPages still decides per build (a server-free app is
 * served as a static export); this only picks the upload path.
 */
export function isNextServerApp(root) {
  const pkg = readPackageJson(root);
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  if (!deps.next) return false;
  const config = NEXT_CONFIGS.map((f) => join(root, f)).find((p) => existsSync(p));
  if (!config) return true;
  return !hasStaticExport(readFileSync(config, "utf8"));
}

/* --------------------------------------------------------------- what to pack */

/** Never packed, whatever .gitignore says: dependencies, build output, local tooling, secrets. */
export const ALWAYS_SKIP_DIRS = new Set(["node_modules", ".next", ".open-next", ".vercel", ".git", ".oxypages", ".svn", ".hg"]);
const ALWAYS_SKIP_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
/** .env, .env.local, .env.production... (variables come from the project's Environment Variables). */
export const isEnvFile = (name) => /^\.env(\..*)?$/.test(name);

/** One .gitignore line -> {re, negate, dirOnly}, or null for blanks and comments. Base = the folder it sits in. */
export function gitignoreRule(line, base) {
  let p = line.replace(/\r$/, "");
  if (!p.trim() || p.startsWith("#")) return null;
  // Trailing spaces are ignored unless escaped.
  p = p.replace(/(?<!\\)\s+$/, "");
  let negate = false;
  if (p.startsWith("!")) {
    negate = true;
    p = p.slice(1);
  } else if (p.startsWith("\\!") || p.startsWith("\\#")) p = p.slice(1);
  let dirOnly = false;
  if (p.endsWith("/")) {
    dirOnly = true;
    p = p.replace(/\/+$/, "");
  }
  if (!p) return null;
  // A slash at the start or in the middle anchors the pattern to `base`; otherwise it matches at any depth.
  const anchored = p.includes("/");
  p = p.replace(/^\/+/, "");
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "*") {
      if (p[i + 1] === "*") {
        const before = i === 0 || p[i - 1] === "/";
        const after = p[i + 2] === "/" || i + 2 === p.length;
        if (before && after) {
          if (p[i + 2] === "/") {
            re += "(?:.*/)?";
            i += 2;
          } else {
            re += ".*";
            i += 1;
          }
          continue;
        }
      }
      re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else if (ch === "[") {
      const end = p.indexOf("]", i + 1);
      if (end === -1) re += "\\[";
      else {
        re += `[${p.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else if (ch === "\\" && i + 1 < p.length) {
      re += p[++i].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    } else re += ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  const prefix = base ? `${base.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/` : "";
  return { re: new RegExp(`^${prefix}${anchored ? "" : "(?:.*/)?"}${re}$`), negate, dirOnly };
}

/** Last matching rule wins (git's rule). rel is POSIX, relative to the project root. */
export function ignoredBy(rules, rel, isDir) {
  let ignored = false;
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.re.test(rel)) ignored = !r.negate;
  }
  return ignored;
}

function readRules(absDir, base) {
  const p = join(absDir, ".gitignore");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").map((l) => gitignoreRule(l, base)).filter(Boolean);
}

/**
 * Every file of the project to upload: .gitignore files honoured (the root one and any in
 * sub-folders), plus ALWAYS_SKIP_DIRS, .env files and OS junk left out always. Symlinks are
 * left out (a build machine could not follow them anyway). Returns [{rel, abs, size, mode}].
 */
export function listSourceFiles(root) {
  const out = [];
  const walk = (abs, relDir, rules) => {
    const here = [...rules, ...readRules(abs, relDir)];
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const p = join(abs, e.name);
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (ALWAYS_SKIP_DIRS.has(e.name)) continue;
        if (ignoredBy(here, rel, true)) continue;
        walk(p, rel, here);
      } else if (e.isFile()) {
        if (ALWAYS_SKIP_FILES.has(e.name) || isEnvFile(e.name)) continue;
        if (ignoredBy(here, rel, false)) continue;
        const st = lstatSync(p);
        out.push({ rel, abs: p, size: st.size, mode: st.mode & 0o111 ? 0o755 : 0o644 });
      }
    }
  };
  walk(root, "", []);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/**
 * What OxyPages reads to pick the install and build commands, the same facts it reads from a
 * repository: the names at the project's top, package.json, .nvmrc / .node-version.
 */
export function projectSnapshot(root, files) {
  const top = [...new Set(files.map((f) => f.rel.split("/")[0]))].slice(0, 500);
  const configs = {};
  for (const name of [".nvmrc", ".node-version"]) {
    if (top.includes(name)) configs[name] = readFileSync(join(root, name), "utf8").slice(0, 200);
  }
  return { files: top, package_json: readPackageJson(root), configs };
}

/* -------------------------------------------------------------------- tar.gz */

function octal(n, len) {
  return n.toString(8).padStart(len - 1, "0") + "\0";
}

function header(name, size, mode, type = "0", mtime = 0) {
  const h = Buffer.alloc(512);
  const nameBuf = Buffer.from(name, "utf8");
  // ustar: up to 100 bytes of name, or prefix (155) + "/" + name (100); longer names get a PAX record first.
  let n = nameBuf;
  let prefix = Buffer.alloc(0);
  if (nameBuf.length > 100) {
    const cut = name.lastIndexOf("/", name.length - 1);
    const pre = cut > 0 ? Buffer.from(name.slice(0, cut), "utf8") : null;
    const rest = cut > 0 ? Buffer.from(name.slice(cut + 1), "utf8") : null;
    if (pre && rest && pre.length <= 155 && rest.length <= 100) {
      prefix = pre;
      n = rest;
    } else n = nameBuf.subarray(0, 100);
  }
  n.copy(h, 0);
  h.write(octal(mode, 8), 100, "ascii");
  h.write(octal(0, 8), 108, "ascii");
  h.write(octal(0, 8), 116, "ascii");
  h.write(octal(size, 12), 124, "ascii");
  h.write(octal(mtime, 12), 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write(type, 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  prefix.copy(h, 345);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + " ", 148, "ascii");
  return h;
}

const pad = (len) => Buffer.alloc((512 - (len % 512)) % 512);

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return Buffer.from(`${len}${body}`, "utf8");
}

/** Pure: a tar archive of these files (contents given or read from disk), names as given. */
export function makeTar(files) {
  const parts = [];
  for (const f of files) {
    const data = f.data ?? readFileSync(f.abs);
    const nameBytes = Buffer.byteLength(f.rel);
    const needsPax = nameBytes > 100 && !(f.rel.lastIndexOf("/") > 0 && Buffer.byteLength(f.rel.slice(0, f.rel.lastIndexOf("/"))) <= 155 && Buffer.byteLength(f.rel.slice(f.rel.lastIndexOf("/") + 1)) <= 100);
    if (needsPax) {
      const rec = paxRecord("path", f.rel);
      parts.push(header(`PaxHeader/${f.rel.slice(-80)}`, rec.length, 0o644, "x"), rec, pad(rec.length));
    }
    parts.push(header(f.rel, data.length, f.mode ?? 0o644), data, pad(data.length));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** Packs the project: {archive (.tar.gz), sha256, bytes, files, rawBytes, snapshot}. */
export function packSource(root, files = listSourceFiles(root)) {
  const tar = makeTar(files);
  const archive = gzipSync(tar, { level: 6 });
  return {
    archive,
    sha256: createHash("sha256").update(archive).digest("hex"),
    bytes: archive.length,
    files: files.length,
    rawBytes: files.reduce((s, f) => s + f.size, 0),
    snapshot: projectSnapshot(root, files),
  };
}
