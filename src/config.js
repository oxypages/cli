import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Two small JSON files:
 *   ~/.config/oxypages/auth.json   the sign-in token (an oxy_ API key), mode 600
 *   <project>/.oxypages/project.json   which OxyPages project this folder deploys to
 * OXYPAGES_TOKEN in the environment beats the file (CI).
 */

export const API_URL = (process.env.OXYPAGES_API_URL || "https://api.oxypages.com").replace(/\/+$/, "");
export const AUTH_URL = (process.env.OXYPAGES_AUTH_URL || "https://mcp.oxypages.com").replace(/\/+$/, "");
export const APP_URL = (process.env.OXYPAGES_APP_URL || "https://app.oxypages.com").replace(/\/+$/, "");

export function configDir() {
  if (process.env.OXYPAGES_CONFIG_DIR) return process.env.OXYPAGES_CONFIG_DIR;
  if (process.platform === "win32" && process.env.APPDATA) return join(process.env.APPDATA, "oxypages");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "oxypages");
}

const authPath = () => join(configDir(), "auth.json");

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(path, value, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", mode ? { mode } : undefined);
  if (mode) {
    try {
      chmodSync(path, mode);
    } catch {
      /* Windows */
    }
  }
}

export function readAuth() {
  return readJson(authPath()) ?? {};
}

/** The token to use, or null for a no-account (temporary) deploy. */
export function currentToken(flagToken) {
  return flagToken || process.env.OXYPAGES_TOKEN || readAuth().token || null;
}

export function saveAuth(patch) {
  writeJson(authPath(), { ...readAuth(), ...patch }, 0o600);
}

export function clearToken() {
  const a = readAuth();
  delete a.token;
  delete a.saved_at;
  if (Object.keys(a).length === 0) rmSync(authPath(), { force: true });
  else writeJson(authPath(), a, 0o600);
}

/* ------------------------------------------------------------ project link */

const linkPath = (root) => join(root, ".oxypages", "project.json");

export function readLink(root) {
  return readJson(linkPath(root));
}

/** The linked project's https address, or null. The file is in the project folder, so a cloned repository can bring its own. */
export function linkUrl(link) {
  try {
    const u = new URL(link?.url);
    if (u.protocol === "https:") return u.href.replace(/\/$/, "");
  } catch {
    /* no address in the file: use the subdomain */
  }
  return /^[a-z0-9-]{1,63}$/i.test(link?.subdomain ?? "") ? `https://${link.subdomain}.myoxypages.com` : null;
}

export function writeLink(root, link) {
  writeJson(linkPath(root), link);
  ignoreOxypagesDir(root);
}

/** Keep .oxypages/ (the link, the last build's output marker) out of Git, like .vercel. */
export function ignoreOxypagesDir(root) {
  const gi = join(root, ".gitignore");
  if (existsSync(join(root, ".git")) || existsSync(gi)) {
    const cur = existsSync(gi) ? readFileSync(gi, "utf8") : "";
    if (!/^\/?\.oxypages\/?$/m.test(cur)) writeFileSync(gi, cur + (cur && !cur.endsWith("\n") ? "\n" : "") + ".oxypages\n");
  }
}

export function removeLink(root) {
  rmSync(join(root, ".oxypages"), { recursive: true, force: true });
}
