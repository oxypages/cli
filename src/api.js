import { readFileSync } from "node:fs";
import { API_URL } from "./config.js";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
export { VERSION };

const UA = `oxypages-cli/${VERSION} node/${process.versions.node}`;

export class ApiError extends Error {
  constructor(message, status, code, body) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** fetch against the API; JSON in, JSON out; throws ApiError with the server's own message. */
export async function api(path, { method = "GET", token, body, form, headers: extra } = {}) {
  const headers = { "user-agent": UA, "x-oxy-agent": "oxypages-cli", accept: "application/json", ...(extra ?? {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`${API_URL}${path}`, { method, headers, body: payload });
  } catch (e) {
    throw new ApiError(`Could not reach ${API_URL} (${e?.cause?.code || e.message}). Check your connection and try again.`, 0, "network");
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  if (!res.ok || data?.ok === false) {
    const msg = data?.error || data?.message || `${res.status} ${res.statusText}`;
    throw new ApiError(msg, res.status, data?.code ?? null, data);
  }
  return data;
}

export function zipForm(zip, fields = {}) {
  const form = new FormData();
  form.append("file", new Blob([zip], { type: "application/zip" }), "app.zip");
  for (const [k, v] of Object.entries(fields)) if (v != null && v !== "") form.append(k, String(v));
  return form;
}
