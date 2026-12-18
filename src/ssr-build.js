// `oxypages build` for Next.js apps that need a server (2026-12-19, owner: "the build step needs
// to be ours for prebuilt to work"). Runs the SAME build the OxyPages build machine runs
// (src/toolchain.js: the builder's own build.mjs + next-ssr.mjs, the pinned OpenNext and
// wrangler), on a throwaway copy of the project like the machine's fresh clone:
//
//   copy the project (Git's file list, so ignored files such as .env.local stay out)
//   -> build.mjs --local --auto: clean install from the lockfile, our next.config wrap and
//      open-next.config, the OpenNext build, the wrangler dry-run bundle, the output split,
//      size / startup / "reads files at runtime" checks, project-code.json for the code gate
//   -> .oxypages/output/files/ (exactly what is uploaded) + .oxypages/output/build-info.json
//
// `oxypages --prebuilt` then uploads that folder (src/prebuilt-ssr.js); nothing is built on
// OxyPages. A build where nothing needs a server ends as a static export, deployed like any
// static build.

import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { api, VERSION } from "./api.js";
import { readLink } from "./config.js";
import { cacheRoot, ensureToolchain } from "./toolchain.js";
import { packageManager, readPackageJson } from "./project.js";

/** Node.js majors the build machine has (builder container/node-version.mjs SUPPORTED_MAJORS). */
export const SUPPORTED_NODE_MAJORS = [20, 22, 24];
export const OUTPUT_DIR = join(".oxypages", "output");
export const OUTPUT_FILES = join(OUTPUT_DIR, "files");
export const BUILD_INFO = join(OUTPUT_DIR, "build-info.json");
export const BUILD_INFO_FORMAT = 1;

const NEXT_CONFIGS = ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.mts", "next.config.cjs", "next.config.cts"];
/** Same text test as the builder's next-auto.mjs configTextSaysExport. */
export const configSaysExport = (text) => /\boutput\s*:\s*["'`]export["'`]/.test(String(text ?? ""));

/** A Next.js app this command builds with the OxyPages toolchain: next in package.json, no output: "export". */
export function usesServerToolchain(root, pkg = readPackageJson(root)) {
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  if (!deps.next) return false;
  const cfg = NEXT_CONFIGS.find((f) => existsSync(join(root, f)));
  return !(cfg && configSaysExport(readFileSync(join(root, cfg), "utf8")));
}

/** Refusals the build machine would give anyway, said before anything runs. */
export function environmentProblem({ platform = process.platform, node = process.versions.node } = {}) {
  if (platform === "win32") return "Building a server-rendered Next.js app needs macOS or Linux (on Windows, run it in WSL).";
  const major = Number(String(node).split(".")[0]);
  if (!SUPPORTED_NODE_MAJORS.includes(major)) {
    return `OxyPages builds with Node.js ${SUPPORTED_NODE_MAJORS.join(", ").replace(/, (\d+)$/, " or $1")}; this computer runs Node.js ${node}. Switch to one of those (nvm use 22) and run the build again.`;
  }
  return null;
}

// ---- the project copy ------------------------------------------------------------------------

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", ".open-next", ".oxypages", ".vercel", ".turbo", ".wrangler"]);

function gitTop(root) {
  const r = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Files a fresh clone would have, plus new files Git would take (never ignored ones). */
export function projectFiles(repo, isGit) {
  if (isGit) {
    const r = spawnSync("git", ["-C", repo, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "buffer", maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error("Could not list the project's files with git.");
    const seen = new Set();
    return r.stdout
      .toString("utf8")
      .split("\0")
      .filter((f) => f && !seen.has(f) && seen.add(f))
      .filter((f) => !f.split("/").some((p) => SKIP_DIRS.has(p)))
      .filter((f) => {
        try {
          lstatSync(join(repo, f));
          return true;
        } catch {
          return false; // deleted, not committed yet
        }
      });
  }
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name);
      const rel = relative(repo, abs).split(sep).join("/");
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(abs);
      } else if (!/^\.env(\..+)?\.local$/.test(e.name)) out.push(rel);
    }
  };
  walk(repo);
  return out;
}

/**
 * The app in a sub-folder of a bigger repository: the cloud clones everything, but only a
 * workspace (npm/yarn workspaces, pnpm-workspace.yaml) can use files outside the app's folder.
 * Without one, copy the app's folder and the repository's top-level files (lockfiles, configs).
 */
export function sliceForProject(files, rootDir, repo) {
  if (!rootDir) return files;
  const pkg = (() => {
    try {
      return JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    } catch {
      return null;
    }
  })();
  if (pkg?.workspaces || existsSync(join(repo, "pnpm-workspace.yaml"))) return files;
  return files.filter((f) => f.startsWith(rootDir + "/") || !f.includes("/"));
}

function copyFiles(repo, files, dest) {
  for (const f of files) {
    const from = join(repo, f);
    const to = join(dest, f);
    mkdirSync(dirname(to), { recursive: true });
    const st = lstatSync(from);
    if (st.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
    else if (st.isFile()) cpSync(from, to);
  }
}

// ---- variables ---------------------------------------------------------------------------------

/** KEY=value lines of a .env file (no expansion), like Next's loader for the plain cases. */
export function parseDotenv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/.exec(raw);
    if (!m) continue;
    let v = (m[2] ?? "").trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1).replace(/\\n/g, v.startsWith('"') ? "\n" : "\\n");
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]] = v;
  }
  return out;
}

/** Next.js production order: the first file that sets a name wins. */
export const ENV_FILES = [".env.production.local", ".env.local", ".env.production", ".env"];

/**
 * The project's build variables: names from OxyPages (values are never sent to a key, by design),
 * values from this computer. Returns { buildEnv, missing: [names], missingPublic: [names] }.
 */
export function localValues(names, root, env = process.env) {
  const files = ENV_FILES.map((f) => (existsSync(join(root, f)) ? parseDotenv(readFileSync(join(root, f), "utf8")) : {}));
  const buildEnv = {};
  const missing = [];
  for (const name of names) {
    const v = env[name] ?? files.find((f) => f[name] !== undefined)?.[name];
    if (v === undefined || v === "") missing.push(name);
    else buildEnv[name] = v;
  }
  return { buildEnv, missing, missingPublic: missing.filter((n) => /^(NEXT_PUBLIC_|PUBLIC_)/.test(n)) };
}

const PUBLIC_COPY_PREFIXES = ["NEXT_PUBLIC_", "NUXT_PUBLIC_", "REACT_APP_", "VITE_", "PUBLIC_"];
const PUBLIC_SYSTEM_KEYS = ["OXY_ENV", "OXY_URL", "OXY_PROJECT_PRODUCTION_URL", "OXY_BRANCH_URL", "OXY_GIT_COMMIT_SHA"];

/** The OXY_* system variables a production Git build gets (builder src/jobs.ts systemEnv), from what this computer knows. */
export function systemEnvFor({ host, sha, branch }) {
  const system = { OXY_ENV: "production", OXY_BUILD_ID: "local", OXY_DEPLOYMENT_ID: "local" };
  if (host) {
    system.OXY_URL = host;
    system.OXY_PROJECT_PRODUCTION_URL = host;
  }
  if (sha) system.OXY_GIT_COMMIT_SHA = sha;
  if (branch) system.OXY_GIT_COMMIT_REF = branch;
  const publicCopies = {};
  for (const k of PUBLIC_SYSTEM_KEYS) if (system[k] !== undefined) for (const p of PUBLIC_COPY_PREFIXES) publicCopies[p + k] = system[k];
  return { system, publicCopies };
}

async function projectVariableNames(link, token) {
  if (!link?.projectId || !token) return null;
  try {
    const r = await api(`/v1/sites/${encodeURIComponent(link.projectId)}/env`, { token });
    return [...new Set((r.variables ?? []).filter((v) => v.environment === "production").map((v) => v.key))];
  } catch {
    return null;
  }
}

// ---- the build ---------------------------------------------------------------------------------

function runBuild(cmd, args, env, log) {
  return new Promise((done) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let reason = null;
    const onData = (b) => {
      for (const l of b.toString("utf8").split(/\r?\n/)) {
        if (!l) continue;
        log(l);
        const m = /^\[oxypages\] (.+)$/.exec(l);
        if (m && !/^(Warning|Note):/.test(m[1])) reason = m[1];
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", (code) => done({ code: code ?? 1, reason }));
    child.on("error", (e) => done({ code: 127, reason: e.message }));
  });
}

const git = (dir, args) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

/**
 * opts: { buildCommand?, token?, json? }. Returns the marker fields for .oxypages/output.json:
 * { output, framework, ssr, buildInfo }.
 */
export async function buildWithToolchain(root, opts, log, step = log) {
  const problem = environmentProblem();
  if (problem) throw new Error(problem);
  const tc = ensureToolchain(step);

  const link = readLink(root);
  const top = gitTop(root);
  const repo = top ?? root;
  const rootDir = relative(repo, root).split(sep).join("/");

  // Variables: the project's names, this computer's values.
  const names = await projectVariableNames(link, opts.token);
  let buildEnv = {};
  const warnings = [];
  if (names === null) {
    if (link?.projectId && opts.token) warnings.push("Could not read the project's environment variable names, so none were set for this build.");
    else if (ENV_FILES.some((f) => existsSync(join(root, f)) && f.endsWith(".local")))
      warnings.push("This folder isn't linked to a project yet, so no project variables were set. Values in .env.local are used only for variables the project has (set them under Environment Variables, then build again).");
  } else if (names.length) {
    const v = localValues(names, root);
    if (v.missingPublic.length) {
      throw new Error(
        `The project sets ${v.missingPublic.join(", ")}, which Next.js writes into the pages at build time, but this computer has no value for ${v.missingPublic.length === 1 ? "it" : "them"}.\n` +
          "OxyPages never sends variable values to the command line. Put the same values in .env.local (or the environment) and run the build again.",
      );
    }
    if (v.missing.length) warnings.push(`No value on this computer for ${v.missing.join(", ")}: the build runs without ${v.missing.length === 1 ? "it" : "them"}. The live app still gets the project's values when it runs.`);
    buildEnv = v.buildEnv;
    step(`Using ${Object.keys(buildEnv).length} of the project's ${names.length} environment variable${names.length === 1 ? "" : "s"} (values from this computer)`);
  }
  const host = link?.url ? String(link.url).replace(/^https?:\/\//, "").replace(/\/.*$/, "") : link?.subdomain ? `${link.subdomain}.myoxypages.com` : null;

  // The throwaway copy.
  const work = join(cacheRoot(), "builds", createHash("sha256").update(root).digest("hex").slice(0, 16));
  rmSync(work, { recursive: true, force: true });
  const copy = join(work, "repo");
  mkdirSync(join(work, "tmp"), { recursive: true });
  const files = sliceForProject(projectFiles(repo, Boolean(top)), rootDir, repo);
  step(`Copying ${files.length} project files to a clean build folder`);
  copyFiles(repo, files, copy);

  const pkg = readPackageJson(root);
  const buildCommand = opts.buildCommand || (typeof pkg?.scripts?.build === "string" && pkg.scripts.build.trim() ? `${packageManager(root)} run build` : "next build");
  const job = {
    environment: "production",
    rootDir,
    preset: { id: "nextjs", label: "Next.js", mode: "ssr", installCommand: "", buildCommand, outputDir: ".next", spa: false },
    buildEnv,
    systemEnv: systemEnvFor({ host, sha: top ? git(repo, ["rev-parse", "HEAD"]) : null, branch: top ? git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]) : null }),
    ssr: { adapter: "opennext", auto: { first: "server", everServer: false } },
  };
  const jobFile = join(work, "job.json");
  const reportFile = join(work, "report.json");
  writeFileSync(jobFile, JSON.stringify(job), { mode: 0o600 });

  step(`Building with the OxyPages toolchain (${tc.id})`);
  const env = { ...process.env, OXY_SSR_ROOT: tc.ssrRoot, OXY_CACHE_TMP: join(work, "tmp"), OXY_NODE_ROOT: join(work, "no-extra-node") };
  const r = await runBuild(process.execPath, [tc.buildScript, "--local", copy, "--auto", "--job-json", jobFile, "--report", reportFile], env, log);
  rmSync(jobFile, { force: true });
  if (r.code !== 0) {
    if (!process.env.OXYPAGES_KEEP_BUILD) rmSync(work, { recursive: true, force: true });
    throw new Error(r.reason ? `The build failed: ${r.reason}` : `The build failed (exit code ${r.code}).`);
  }
  const report = JSON.parse(readFileSync(reportFile, "utf8"));
  const projectCopy = rootDir ? join(copy, rootDir) : copy;
  const outAbs = resolve(projectCopy, report.outputDir ?? ".");
  const server = Boolean(report.ssr) && report.rendering?.mode !== "static";

  // The output, exactly as uploaded.
  rmSync(join(root, OUTPUT_DIR), { recursive: true, force: true });
  mkdirSync(join(root, OUTPUT_DIR), { recursive: true });
  cpSync(outAbs, join(root, OUTPUT_FILES), { recursive: true, verbatimSymlinks: true });
  const ssr = report.ssr ?? {};
  const buildInfo = {
    format: BUILD_INFO_FORMAT,
    toolchain: tc.id,
    opennext: tc.opennext,
    wrangler: tc.wrangler,
    next: ssr.next_version ?? null,
    node: process.versions.node,
    platform: `${process.platform}-${process.arch}`,
    cli: VERSION,
    rendering: server ? "server" : "static",
    built_at: new Date().toISOString(),
    ...(server
      ? { report: { raw_bytes: ssr.raw_bytes ?? null, gzip_bytes: ssr.gzip_bytes ?? null, startup_ms: ssr.startup_ms ?? null, routes: ssr.routes ?? null, warnings: ssr.warnings ?? [], project_code: ssr.project_code ?? null } }
      : {}),
  };
  writeFileSync(join(root, BUILD_INFO), JSON.stringify(buildInfo, null, 2) + "\n");
  if (!process.env.OXYPAGES_KEEP_BUILD) rmSync(work, { recursive: true, force: true });
  for (const w of warnings) log(`Warning: ${w}`);
  return { output: OUTPUT_FILES.split(sep).join("/"), framework: "Next.js", ssr: server, buildInfo, files: report.files, bytes: report.bytes };
}

export function readBuildInfo(root) {
  try {
    return JSON.parse(readFileSync(join(root, BUILD_INFO), "utf8"));
  } catch {
    return null;
  }
}

/** Every regular file under dir (dot folders included: .oxypages/ssr/ is the server build), posix paths. */
export function outputFiles(dir) {
  const out = [];
  const walk = (abs) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const p = join(abs, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push({ rel: relative(dir, p).split(sep).join("/"), abs: p, size: statSync(p).size });
    }
  };
  walk(dir);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}
