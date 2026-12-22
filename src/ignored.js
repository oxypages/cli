import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/**
 * WHAT .gitignore HIDES (2026-12-22), for the two uploads that send a project's own folder: a
 * plain site and the source of a server-rendered app. Inside a Git repository Git answers, so
 * the repository's rules above the folder, .git/info/exclude and files committed on purpose all
 * count. Without git the .gitignore files are read here. Build output folders never come through
 * here: they are normally ignored on purpose and upload in full.
 */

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

/** The repository a folder is in: the nearest folder upwards holding .git, or null. */
function repoTop(root) {
  for (let d = root; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
}

function git(dir, args) {
  // Run from a Git hook, these would point Git at another repository.
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[k];
  // cwd: Windows looks for git.exe in the current folder first, and that is the project's.
  return spawnSync("git", ["-c", "core.fsmonitor=false", "-C", dir, ...args], { cwd: dirname(process.execPath), env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

// macOS can store a name decomposed while Git lists it composed.
const nfc = (s) => s.normalize("NFC");

/** Untracked files and folders ("keys/") Git ignores under dir; null when Git can't say. */
function gitIgnored(dir) {
  const r = git(dir, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
  return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : null;
}

/**
 * The rules for a walk of `root`: call enter(abs, rel) on each folder before asking has(rel, isDir)
 * about what is in it. rel is POSIX, relative to root. A file inside an ignored folder is only
 * known through that folder.
 */
export function ignoredIn(root) {
  root = realpathSync(root);
  const top = repoTop(root);
  let prefix = top ? relative(top, root).split(sep).join("/") : "";
  let rules = [];
  const listed = new Set();
  const add = (entries, rel) => {
    for (const e of entries) listed.add(nfc((rel ? `${rel}/` : "") + e));
  };

  let useGit = false;
  if (top) {
    // 0: the folder itself is ignored (a build folder, or a home folder kept in Git). The rules
    // above say nothing about its files then, only its own .gitignore does.
    const self = git(root, ["check-ignore", "-q", "."]).status;
    const entries = self === 1 ? gitIgnored(root) : null;
    if (entries) {
      useGit = true;
      add(entries, "");
    } else if (self === 0) {
      prefix = "";
    } else {
      let at = "";
      for (const part of prefix ? prefix.split("/") : []) {
        rules.push(...readRules(join(top, at), at));
        at = at ? `${at}/${part}` : part;
        if (ignoredBy(rules, at, true)) {
          rules = [];
          prefix = "";
          break;
        }
      }
    }
  }
  const full = (rel) => (prefix ? (rel ? `${prefix}/${rel}` : prefix) : rel);

  return {
    enter(abs, rel) {
      if (!useGit) rules.push(...readRules(abs, full(rel)));
      else if (rel && existsSync(join(abs, ".git"))) {
        // A submodule or a repository inside this one: Git lists it on its own.
        const entries = gitIgnored(abs);
        if (entries) add(entries, rel);
      }
    },
    has(rel, isDir) {
      return useGit ? listed.has(nfc(isDir ? `${rel}/` : rel)) : ignoredBy(rules, full(rel), isDir);
    },
  };
}
