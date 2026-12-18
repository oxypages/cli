// OxyPages ISR store client, shared by the three OpenNext overrides beside it
// (specs/NEXTJS-SSR-2026-12.md 2.4 and section 12). Bundled INTO the customer's
// Worker by OpenNext, so it carries no credentials and no site id: every fetch a
// dispatched script makes goes through oxypages-fn-outbound, which answers the
// internal origin itself and adds the site and script from its own dispatch
// parameters (the store looks the build up from the script).
//
// Mode, read per call from process.env.OXY_SSR_ISR (OpenNext copies the
// Worker's plain-text bindings into process.env; the API sets it at upload):
//   unset / "off" - no store calls at all: every get is a miss, writes are
//                   dropped (a deployment made before the store existed).
//   "read"        - get asks the store (the build-time seed); writes dropped.
//   "full"        - get, set, delete, tag revalidation and checks, and
//                   regeneration requests go to the store (M4).
// No store answer can fail a render: errors and timeouts are misses.
//
// The calls use the runtime's own fetch, never Next's patched one: inside a render
// Next would otherwise treat a cache call like a data fetch (cache it, or mark the
// page dynamic). `next: { internal: true }` is Next's own bypass, kept as a second
// guard when the original is not exposed.

export const ORIGIN = "https://isr.oxy.internal";
const TIMEOUT_MS = 5000;

export function mode() {
  const v = typeof process !== "undefined" && process.env ? process.env.OXY_SSR_ISR : undefined;
  return v === "read" || v === "full" ? v : "off";
}

/** The unpatched fetch: Next keeps it on its patched function as _nextOriginalFetch. */
export function rawFetch() {
  const f = globalThis.fetch;
  return (f && typeof f._nextOriginalFetch === "function" ? f._nextOriginalFetch : f).bind(globalThis);
}

export async function storeFetch(method, path, body) {
  const init = { method, headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS), next: { internal: true } };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return rawFetch()(`${ORIGIN}${path}`, init);
}

/** Fire-and-forget write: never throws, never blocks a render on an error. */
export async function storeWrite(method, path, body) {
  try {
    const res = await storeFetch(method, path, body);
    await res.body?.cancel();
  } catch {
    /* the store is best effort: the page still renders */
  }
}

/** A JSON answer, or null on any failure (a miss). */
export async function storeJson(method, path, body) {
  try {
    const res = await storeFetch(method, path, body);
    if (res.status !== 200) {
      await res.body?.cancel();
      return null;
    }
    return await res.json();
  } catch {
    return null;
  }
}
