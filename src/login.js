import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { APP_URL, AUTH_URL, readAuth, saveAuth } from "./config.js";
import { api } from "./api.js";

/**
 * `oxypages login`: the same "Sign in with OxyPages" that Claude and ChatGPT
 * use (OAuth 2.1 + PKCE, api routes/oauth.ts), with a loopback redirect.
 * The browser opens app.oxypages.com, the person signs in (or signs up) and
 * approves, and the token comes back to a one-shot server on 127.0.0.1.
 * The token is an ordinary API key, listed and revocable under
 * Account Settings -> API Keys as "OxyPages CLI". Logging in again replaces it.
 */

// Registered once with the client, so later logins reuse the client and the
// server swaps the old key for the new one instead of piling keys up.
const PORTS = [53682, 53683, 53684, 53685, 53686];
const redirectFor = (port) => `http://127.0.0.1:${port}/callback`;

async function oauthPost(path, body, asForm = false) {
  const res = await fetch(`${AUTH_URL}${path}`, {
    method: "POST",
    headers: { "content-type": asForm ? "application/x-www-form-urlencoded" : "application/json", accept: "application/json" },
    body: asForm ? new URLSearchParams(body).toString() : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error_description || data.error || `Sign-in failed (${res.status}).`);
  return data;
}

async function clientId() {
  const saved = readAuth();
  if (saved.client_id && Array.isArray(saved.redirect_uris) && saved.redirect_uris.length === PORTS.length) return saved.client_id;
  const reg = await oauthPost("/oauth/register", { client_name: "OxyPages CLI", redirect_uris: PORTS.map(redirectFor) });
  saveAuth({ client_id: reg.client_id, redirect_uris: PORTS.map(redirectFor) });
  return reg.client_id;
}

function listen(port, handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.once("error", () => resolve(null));
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

/** The command that opens a web address, or null for anything that is not one (a file, an app). */
export function browserCommand(url, platform = process.platform, env = process.env) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (platform === "darwin") return ["open", [u.href]];
  // Not `cmd /c start`: cmd ends the address at its first &. The full path, because Windows looks
  // for a program in the current folder first.
  if (platform === "win32") return [`${env.SystemRoot || "C:\\Windows"}\\System32\\rundll32.exe`, ["url.dll,FileProtocolHandler", u.href]];
  return ["xdg-open", [u.href]];
}

export function openBrowser(url) {
  const command = browserCommand(url);
  if (!command) return;
  try {
    const child = spawn(...command, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* the URL is printed anyway */
  }
}

const PAGE = (title, line) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;background:#fafafa;color:#111"><div style="text-align:center"><h1 style="font-size:22px">${title}</h1><p style="color:#555">${line}</p></div></body>`;

export async function loginWithBrowser({ log, noOpen = false }) {
  const id = await clientId();
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");

  let settle;
  const done = new Promise((resolve, reject) => (settle = { resolve, reject }));
  let server = null;
  let port = null;
  for (const p of PORTS) {
    server = await listen(p, (req, res) => {
      const u = new URL(req.url, `http://127.0.0.1:${p}`);
      if (u.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const err = u.searchParams.get("error");
      if (err) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE("Sign-in cancelled", "You can close this tab."));
        settle.reject(new Error(u.searchParams.get("error_description") || "Sign-in was cancelled."));
        return;
      }
      if (u.searchParams.get("state") !== state || !u.searchParams.get("code")) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(PAGE("Sign-in failed", "This link did not match. Run oxypages login again."));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE("You're signed in to the OxyPages CLI", "You can close this tab and go back to your terminal."));
      settle.resolve(u.searchParams.get("code"));
    });
    if (server) {
      port = p;
      break;
    }
  }
  if (!server) throw new Error(`Ports ${PORTS[0]}-${PORTS[PORTS.length - 1]} are all busy, so the browser sign-in can't call back. Use  oxypages login --token <key>  with a key from Account Settings -> API Keys.`);

  const redirectUri = redirectFor(port);
  const url = new URL(`${APP_URL}/oauth/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    scope: "sites",
  }).toString();

  log("Opening your browser to sign in. If it doesn't open, go to:");
  log(`  ${url.toString()}`);
  if (!noOpen) openBrowser(url.toString());

  const timer = setTimeout(() => settle.reject(new Error("Timed out waiting for the browser sign-in (5 minutes). Run oxypages login again.")), 5 * 60_000);
  try {
    const code = await done;
    const tok = await oauthPost("/oauth/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri, client_id: id }, true);
    if (!tok.access_token) throw new Error("Sign-in returned no token.");
    saveAuth({ token: tok.access_token, saved_at: new Date().toISOString() });
    return tok.access_token;
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/** Check a pasted key works before saving it. */
export async function loginWithToken(token) {
  if (!/^oxy_[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error("That doesn't look like an OxyPages API key (they start with oxy_).");
  await api("/v1/sites", { token });
  saveAuth({ token, saved_at: new Date().toISOString() });
}
