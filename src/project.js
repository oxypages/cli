import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { ignoredIn } from "./ignored.js";

/**
 * What to deploy: find the project, run its build on this machine (the way
 * `vercel deploy --temporary` builds locally), and pick the output folder.
 * OxyPages never builds an upload - a Git-connected project builds on our
 * servers instead.
 */

export function readPackageJson(dir) {
  const p = join(dir, "package.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    throw new Error(`package.json in ${dir} is not valid JSON.`);
  }
}

export function packageManager(dir) {
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(dir, "yarn.lock"))) return "yarn";
  if (existsSync(join(dir, "bun.lockb")) || existsSync(join(dir, "bun.lock"))) return "bun";
  return "npm";
}

function deps(pkg) {
  return { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
}

/** The framework, from package.json, and where its static build lands. */
export function detectFramework(pkg) {
  const d = deps(pkg);
  if (d.next) return { name: "Next.js", outputs: ["out"] };
  if (d.nuxt) return { name: "Nuxt", outputs: [".output/public", "dist"] };
  if (d["@sveltejs/kit"]) return { name: "SvelteKit", outputs: ["build"] };
  if (d.astro) return { name: "Astro", outputs: ["dist"] };
  if (d.gatsby) return { name: "Gatsby", outputs: ["public"] };
  if (d["@angular/core"]) return { name: "Angular", outputs: ["dist"] };
  if (d["react-scripts"]) return { name: "Create React App", outputs: ["build"] };
  if (d["@remix-run/dev"] || d["@react-router/dev"]) return { name: "React Router", outputs: ["build/client"] };
  if (d.vite) return { name: "Vite", outputs: ["dist"] };
  if (d["@11ty/eleventy"]) return { name: "Eleventy", outputs: ["_site"] };
  if (d.vitepress) return { name: "VitePress", outputs: [".vitepress/dist", "docs/.vitepress/dist"] };
  if (d["@docusaurus/core"]) return { name: "Docusaurus", outputs: ["build"] };
  return null;
}

const COMMON_OUTPUTS = ["dist", "build", "out", "public", "_site", ".output/public", "build/client"];

function hasHtml(dir, depth = 0) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return false;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() && /\.html?$/i.test(e.name)) return true;
    if (e.isDirectory() && depth < 3 && e.name !== "node_modules" && hasHtml(join(dir, e.name), depth + 1)) return true;
  }
  return false;
}

/** Angular writes dist/<project>/browser (v17+) or dist/<project>. */
function angularOutput(root) {
  const dist = join(root, "dist");
  if (!existsSync(dist)) return null;
  for (const e of readdirSync(dist, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    for (const cand of [join("dist", e.name, "browser"), join("dist", e.name)]) {
      if (existsSync(join(root, cand, "index.html"))) return cand;
    }
  }
  return null;
}

export function findOutput(root, framework) {
  if (framework?.name === "Angular") {
    const a = angularOutput(root);
    if (a) return a;
  }
  const order = [...(framework?.outputs ?? []), ...COMMON_OUTPUTS];
  for (const cand of order) {
    if (existsSync(join(root, cand, "index.html"))) return cand;
  }
  for (const cand of order) {
    if (hasHtml(join(root, cand))) return cand;
  }
  return null;
}

/**
 * Whether a folder is really inside the project, symlinks followed. A cloned repository names its
 * own output folder; only a folder the person typed (--output) may be anywhere else.
 */
export function insideProject(root, dir) {
  const rel = relative(realpathSync(root), realpathSync(dir));
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function runCommand(command, cwd, log, quiet = false) {
  log(`> ${command}`);
  // The project's packages run in here: they have no use for the deploy key.
  const env = { ...process.env };
  delete env.OXYPAGES_TOKEN;
  // --json keeps stdout for the result alone: the build's output goes to stderr.
  const r = spawnSync(command, { cwd, stdio: quiet ? ["inherit", 2, 2] : "inherit", shell: true, env });
  if (r.error) throw new Error(`Could not run "${command}": ${r.error.message}`);
  if (r.status !== 0) throw new Error(`"${command}" failed (exit code ${r.status}).`);
}

/**
 * Decide what folder to upload. Returns { dir, label, framework, built }.
 * opts: { build: boolean, buildCommand?: string, output?: string, preferredOutput?: string, install?: boolean, quiet?: boolean }
 * preferredOutput: the output folder a project config file names, used after the build when it exists.
 */
export function prepare(root, opts, log) {
  if (opts.output) {
    const dir = resolve(root, opts.output);
    if (!existsSync(dir)) throw new Error(`The output folder ${opts.output} does not exist.`);
    return { dir, label: opts.output, framework: null, built: false };
  }
  const pkg = readPackageJson(root);
  const framework = detectFramework(pkg);
  const buildScript = typeof pkg?.scripts?.build === "string" && pkg.scripts.build.trim() ? pkg.scripts.build : null;
  const buildCommand = opts.buildCommand || (buildScript ? `${packageManager(root)} run build` : null);

  if (!pkg && !opts.buildCommand) {
    // A plain folder of HTML, CSS and JS: upload it as it is.
    return { dir: root, label: ".", framework: null, built: false };
  }

  if (opts.build && buildCommand) {
    if (pkg && !existsSync(join(root, "node_modules")) && opts.install !== false) {
      runCommand(`${packageManager(root)} install`, root, log, opts.quiet);
    }
    runCommand(buildCommand, root, log, opts.quiet);
  } else if (!buildCommand) {
    // package.json with no build script: a static site that happens to have one.
    return { dir: root, label: ".", framework, built: false };
  }

  const out = opts.preferredOutput && existsSync(join(root, opts.preferredOutput)) ? opts.preferredOutput : findOutput(root, framework);
  if (!out) {
    if (framework?.name === "Next.js" && existsSync(join(root, ".next"))) {
      throw new Error(
        "This Next.js app needs a server, so it has no static output to upload.\n" +
          "Run  oxypages  without --output / --build-command / --no-build and OxyPages builds it from the source,\n" +
          "or add  output: \"export\"  to next.config for a static site.",
      );
    }
    throw new Error(
      "The build finished but no output folder with HTML was found (looked for dist, build, out, public).\n" +
        "Point at it with  --output <folder>.",
    );
  }
  if (!opts.build && !insideProject(root, join(root, out))) {
    throw new Error(`The output folder ${out} points outside this project. If that is right, deploy it with  --output ${out}.`);
  }
  return { dir: join(root, out), label: out, framework, built: true };
}

/* ------------------------------------------------------------- file list */

const SKIP_DIRS = new Set(["node_modules", ".git", ".svn", ".hg", ".oxypages", ".vercel", ".netlify", ".next", ".cache", ".turbo"]);
// Never uploaded from a project root (they would be public).
const SKIP_ROOT_FILES = new Set(["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "npm-shrinkwrap.json"]);

function skipFile(name) {
  if (name === ".DS_Store" || name === "Thumbs.db" || name === "desktop.ini") return true;
  if (/^\.env(\..*)?$/.test(name)) return true;
  if (/\.map$/i.test(name)) return true;
  return false;
}

/**
 * Every file under dir, relative POSIX paths, skipping junk, secrets and dot folders. When the
 * project's own folder is the upload, files .gitignore hides are left out too, and their paths
 * pushed to `leftOut`: everything uploaded gets a public address.
 */
export function listFiles(dir, { isProjectRoot = false, includeIgnored = false, leftOut = [] } = {}) {
  const out = [];
  const rules = isProjectRoot && !includeIgnored ? ignoredIn(dir) : null;
  const walk = (abs, relDir, hidden) => {
    if (!hidden) rules?.enter(abs, relDir);
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const p = join(abs, e.name);
      const rel = relative(dir, p).split(sep).join("/");
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (e.name.startsWith(".") && e.name !== ".well-known") continue;
        walk(p, rel, hidden || !!rules?.has(rel, true));
      } else if (e.isFile()) {
        if (skipFile(e.name)) continue;
        if (e.name.startsWith(".") && !rel.startsWith(".well-known/") && e.name !== "_redirects" && e.name !== "_headers") continue;
        if (isProjectRoot && !rel.includes("/") && SKIP_ROOT_FILES.has(e.name)) continue;
        if (hidden || rules?.has(rel, false)) leftOut.push(rel);
        else out.push({ rel, abs: p, size: statSync(p).size });
      }
    }
  };
  walk(dir, "", false);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}
