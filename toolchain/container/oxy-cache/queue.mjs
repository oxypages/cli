// OpenNext revalidation queue (SSR spec 2.4): a stale page asks the store to
// regenerate it. The store dedupes and runs the render itself (4.6), so no
// WORKER_SELF_REFERENCE service binding is needed.
import { mode, storeWrite } from "./store.mjs";

export default {
  name: "oxy-queue",

  async send(message) {
    if (mode() !== "full") return;
    const body = message && message.MessageBody;
    if (!body || typeof body.url !== "string") return;
    let path = body.url;
    try {
      path = new URL(body.url, "https://x.invalid").pathname;
    } catch {
      return;
    }
    await storeWrite("POST", "/v1/regen", { path, lastModified: typeof body.lastModified === "number" ? body.lastModified : null });
  },
};
