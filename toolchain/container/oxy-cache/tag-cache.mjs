// OpenNext tag cache, "nextMode" (SSR spec 2.4, section 12).
//
// Pages: the store PUSHES invalidation into the entries (4.5): a page a tag or
// path revalidated is already deleted or marked stale when the edge or get()
// reads it.
//
// Fetch entries: Next 16.5 does not put a fetch entry's tags in the value it
// hands to set() (M0 check 4), so the store cannot push into them. OpenNext asks
// hasBeenRevalidated / isStale with the tags at read time instead, and the store
// answers from its per-site tag table (same rules as OpenNext's D1 tag cache).
// One store call answers all three questions; answers are kept a second per
// (tags, lastModified) so OpenNext's back-to-back questions cost one call.
import { mode, storeJson, storeWrite } from "./store.mjs";

const MEMO_MS = 1000;
const memo = new Map();

/** Tests only. */
export function _clearTagMemo() {
  memo.clear();
}

async function check(tags, lastModified) {
  if (mode() === "off" || !Array.isArray(tags) || tags.length === 0) return null;
  const lm = typeof lastModified === "number" && Number.isFinite(lastModified) ? lastModified : null;
  const key = `${lm}|${tags.join("\u0000")}`;
  // performance.now(), not Date.now(): under Cache Components Next aborts a prerender that reads
  // Date.now() (opennextjs-cloudflare#1458), and this runs inside renders.
  const now = performance.now();
  const have = memo.get(key);
  if (have && have.exp > now) return have.p;
  const p = storeJson("POST", "/v1/tags/check", { tags, lm }).then((j) =>
    j && typeof j === "object" ? { revalidated: j.revalidated === true, stale: j.stale === true, last: typeof j.last === "number" ? j.last : 0 } : null,
  );
  if (memo.size > 500) memo.clear();
  memo.set(key, { p, exp: now + MEMO_MS });
  return p;
}

export default {
  name: "oxy-tag-cache",
  mode: "nextMode",

  async getLastRevalidated(tags) {
    return (await check(tags, null))?.last ?? 0;
  },

  async hasBeenRevalidated(tags, lastModified) {
    return (await check(tags, lastModified))?.revalidated ?? false;
  },

  async isStale(tags, lastModified) {
    return (await check(tags, lastModified))?.stale ?? false;
  },

  async writeTags(tags) {
    if (mode() !== "full" || !Array.isArray(tags) || tags.length === 0) return;
    memo.clear();
    await storeWrite("POST", "/v1/tags/revalidate", { tags });
  },
};
