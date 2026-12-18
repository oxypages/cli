// OpenNext IncrementalCache backed by the OxyPages ISR store (SSR spec 2.4, section 12).
// Types "cache", "fetch" and "composable" are all passed through as they are.
import { mode, storeJson, storeWrite } from "./store.mjs";

export default {
  name: "oxy-incremental-cache",

  async get(key, cacheType = "cache") {
    if (mode() === "off") return null;
    const j = await storeJson("GET", `/v1/entry?k=${encodeURIComponent(key)}&t=${encodeURIComponent(cacheType)}`);
    if (!j || typeof j !== "object" || j.value === undefined || j.value === null) return null;
    return { value: j.value, lastModified: typeof j.lastModified === "number" ? j.lastModified : undefined };
  },

  async set(key, value, cacheType = "cache") {
    if (mode() !== "full") return;
    await storeWrite("PUT", "/v1/entry", { k: key, t: cacheType, value });
  },

  async delete(key) {
    if (mode() !== "full") return;
    await storeWrite("DELETE", `/v1/entry?k=${encodeURIComponent(key)}`);
  },
};
