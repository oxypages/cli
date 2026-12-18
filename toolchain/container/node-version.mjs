// Node.js version selection for a build (Vercel's rules, container/Dockerfile
// installs the majors). Pure, no dependencies: test/node-version.test.ts runs
// it in plain Node.
//
// Vercel picks a MAJOR, never an exact version: the image carries the newest
// patch of each supported major, and a project's request is matched against
// the whole major (semver `intersects(range, "<major>.x")`), so "20.11.0",
// "^20.5" and "20.x" all mean Node 20, and ">=18" means the newest major the
// image has.
//
// Order (first that matches an installed major wins):
//   1. package.json engines.node (Vercel: it overrides the project setting).
//      When the project setting ALSO fits the range, the setting's major is
//      kept, so ">=20" + setting 22 builds on 22, not on the newest.
//   2. the project's Node.js setting (site_git_links.node_version, which
//      the API sends as preset.nodeVersion).
//   3. .nvmrc / .node-version (not read by Vercel; harmless and common).
//   4. DEFAULT_MAJOR.
// A request no installed major satisfies is a WARNING and falls through to
// the next source (Vercel fails the build; we prefer building on the default).

export const SUPPORTED_MAJORS = [20, 22, 24];
export const DEFAULT_MAJOR = 22;
const LTS_CODENAMES = { iron: 20, jod: 22, krypton: 24 };

// Versions as one integer: major * 1e6 + minor * 1e3 + patch (minor/patch < 1000).
const V = (maj, min = 0, pat = 0) => maj * 1_000_000 + min * 1_000 + pat;
const INF = Number.MAX_SAFE_INTEGER;

/** "v20.1.3-rc.1" -> { parts: [20, 1, 3], given: 3 }; "20.x" -> { parts: [20], given: 1 }; "*" -> given 0. Null when not a version. */
function parsePartial(s) {
  const t = s.trim().replace(/^v/i, "").replace(/[-+].*$/, "");
  if (t === "" || t === "*" || t.toLowerCase() === "x") return { parts: [], given: 0 };
  const segs = t.split(".");
  if (segs.length > 3) return null;
  const parts = [];
  for (const seg of segs) {
    if (seg === "*" || seg.toLowerCase() === "x") break;
    if (!/^\d{1,6}$/.test(seg)) return null;
    parts.push(Math.min(999, Number(seg)));
  }
  return { parts, given: parts.length };
}

/** Lower bound (inclusive) and upper bound (exclusive) of the versions a partial names. */
function spanOf(p) {
  const [a = 0, b = 0, c = 0] = p.parts;
  if (p.given === 0) return [0, INF];
  if (p.given === 1) return [V(a), V(a + 1)];
  if (p.given === 2) return [V(a, b), V(a, b + 1)];
  return [V(a, b, c), V(a, b, c) + 1];
}

/** One comparator -> [lo, hi) or null when unparseable. */
function comparatorSpan(tok) {
  const m = /^(>=|<=|>|<|=|\^|~>?|)(.*)$/.exec(tok);
  if (!m) return null;
  const op = m[1];
  const p = parsePartial(m[2]);
  if (!p) return null;
  const [lo, hi] = spanOf(p);
  const [a = 0, b = 0] = p.parts;
  switch (op) {
    case "":
    case "=":
      return [lo, hi];
    case ">=":
      return [lo, INF];
    case ">":
      return [hi, INF];
    case "<":
      return [0, lo];
    case "<=":
      return [0, hi];
    case "^":
      if (p.given === 0) return [0, INF];
      return [lo, a > 0 ? V(a + 1) : p.given >= 2 && b > 0 ? V(0, b + 1) : hi];
    case "~":
    case "~>":
      if (p.given <= 1) return [lo, hi];
      return [lo, V(a, b + 1)];
    default:
      return null;
  }
}

/** A range (npm semver syntax) as a list of [lo, hi) intervals (one per `||` set). Null when unparseable. */
export function rangeIntervals(range) {
  const out = [];
  for (const raw of String(range).split("||")) {
    let set = raw.trim().replace(/(>=|<=|>|<|=|\^|~>?)\s+/g, "$1");
    let lo = 0;
    let hi = INF;
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(set);
    if (hyphen) {
      const a = parsePartial(hyphen[1]);
      const b = parsePartial(hyphen[2]);
      if (!a || !b) return null;
      lo = spanOf(a)[0];
      hi = b.given === 0 ? INF : spanOf(b)[1];
    } else {
      for (const tok of set.split(/\s+/).filter(Boolean)) {
        const s = comparatorSpan(tok);
        if (!s) return null;
        lo = Math.max(lo, s[0]);
        hi = Math.min(hi, s[1]);
      }
    }
    out.push([lo, hi]);
  }
  return out;
}

/** Does `range` admit any version of `major` (semver intersects(range, "<major>.x"))? */
export function rangeAllowsMajor(range, major) {
  const sets = rangeIntervals(range);
  if (!sets) return false;
  const wlo = V(major);
  const whi = V(major + 1);
  return sets.some(([lo, hi]) => Math.max(lo, wlo) < Math.min(hi, whi));
}

/**
 * The installed majors a request allows, newest first. Understands npm
 * ranges plus the .nvmrc aliases (lts/*, lts/<codename>, node, latest,
 * current, stable). `null` = not a version request we can read.
 */
export function majorsFor(request, installedMajors) {
  const r = String(request ?? "").trim().toLowerCase();
  if (!r) return null;
  const newestFirst = [...installedMajors].sort((a, b) => b - a);
  if (r === "node" || r === "latest" || r === "current" || r === "stable" || r === "lts/*" || r === "lts") return newestFirst.slice(0, 1);
  const lts = /^lts\/([a-z]+)$/.exec(r);
  if (lts) {
    const m = LTS_CODENAMES[lts[1]];
    return m && installedMajors.includes(m) ? [m] : [];
  }
  if (!rangeIntervals(r)) return null;
  return newestFirst.filter((m) => rangeAllowsMajor(r, m));
}

/**
 * Picks the build's Node major.
 *   inputs: { engines?, setting?, nvmrc? }  (strings as found)
 *   installed: { [major]: "22.23.4" }       (what this image has)
 * Returns { major, version, source, requested, warnings[] }.
 */
export function pickNode(inputs, installed) {
  const majors = Object.keys(installed).map(Number).filter((n) => Number.isInteger(n));
  const warnings = [];
  const fallback = majors.includes(DEFAULT_MAJOR) ? DEFAULT_MAJOR : [...majors].sort((a, b) => b - a)[0];
  const done = (major, source, requested) => ({ major, version: installed[major], source, requested: requested ?? null, warnings });

  const settingMajors = inputs.setting ? majorsFor(inputs.setting, majors) : null;
  if (inputs.engines) {
    const fit = majorsFor(inputs.engines, majors);
    if (fit && fit.length) {
      const keep = settingMajors?.find((m) => fit.includes(m));
      return done(keep ?? fit[0], keep ? "setting" : "engines", keep ? inputs.setting : inputs.engines);
    }
    warnings.push(
      fit === null
        ? `package.json engines.node "${inputs.engines}" is not a version range OxyPages can read.`
        : `package.json engines.node "${inputs.engines}" matches none of the Node.js versions OxyPages builds with (${majors.sort((a, b) => a - b).join(", ")}).`,
    );
  }
  if (inputs.setting) {
    if (settingMajors && settingMajors.length) return done(settingMajors[0], "setting", inputs.setting);
    warnings.push(`The project's Node.js version "${inputs.setting}" is not one OxyPages builds with (${majors.sort((a, b) => a - b).join(", ")}).`);
  }
  if (inputs.nvmrc) {
    const fit = majorsFor(inputs.nvmrc, majors);
    if (fit && fit.length) return done(fit[0], "nvmrc", inputs.nvmrc);
    warnings.push(`.nvmrc / .node-version asks for "${inputs.nvmrc}", which is not one of the Node.js versions OxyPages builds with.`);
  }
  return done(fallback, "default", null);
}
