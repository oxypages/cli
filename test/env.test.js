import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envTarget, environmentOf, listEnv, removeEnv, setEnv, stripOneNewline } from "../src/env.js";

const SITE = "11111111-2222-3333-4444-555555555555";

test("environmentOf: production by default, prod alias, preview, no development", () => {
  assert.deepEqual(environmentOf(undefined), { environment: "production" });
  assert.deepEqual(environmentOf("prod"), { environment: "production" });
  assert.deepEqual(environmentOf("Preview"), { environment: "preview" });
  assert.match(environmentOf("development").error, /no development/);
  assert.match(environmentOf("staging").error, /Unknown environment/);
});

test("stripOneNewline drops exactly one trailing newline", () => {
  assert.equal(stripOneNewline("abc\n"), "abc");
  assert.equal(stripOneNewline("abc\r\n"), "abc");
  assert.equal(stripOneNewline("abc\n\n"), "abc\n");
  assert.equal(stripOneNewline(" a b "), " a b ");
});

test("envTarget: linked folder, --project by subdomain, --function by name", async () => {
  const root = mkdtempSync(join(tmpdir(), "oxy-env-"));
  await assert.rejects(envTarget({ token: "t", root }), /isn't linked/);
  mkdirSync(join(root, ".oxypages"));
  writeFileSync(join(root, ".oxypages", "project.json"), JSON.stringify({ projectId: SITE, name: "shop" }));
  assert.equal((await envTarget({ token: "t", root })).base, `/v1/sites/${SITE}/env`);
  const apiFn = async (path) => (path === "/v1/sites" ? { sites: [{ id: SITE, subdomain: "site-abc", name: "shop" }] } : { functions: [{ id: "f1", name: "hello", host: "function-abcd1234.myoxypages.com" }] });
  assert.equal((await envTarget({ token: "t", root, project: "site-abc", apiFn })).base, `/v1/sites/${SITE}/env`);
  await assert.rejects(envTarget({ token: "t", root, project: "nope", apiFn }), /No project "nope"/);
  const fn = await envTarget({ token: "t", root, fn: "hello", apiFn });
  assert.equal(fn.base, "/v1/functions/f1/env");
  assert.equal(fn.isFunction, true);
});

test("setEnv: add refuses an existing name, update refuses a missing one, the value only goes in the POST body", async () => {
  const calls = [];
  const apiFn = async (path, opts = {}) => {
    calls.push({ path, ...opts });
    if (!opts.method) return { variables: [{ key: "OLD", kind: "secret", environment: "production" }] };
    return { ok: true, kind: "secret" };
  };
  const target = { base: `/v1/sites/${SITE}/env`, isFunction: false };
  await assert.rejects(setEnv(target, { token: "t", key: "OLD", value: "v", environment: "production", apiFn }), /already exists/);
  await assert.rejects(setEnv(target, { token: "t", key: "NEW", value: "v", environment: "production", replace: true, apiFn }), /doesn't exist/);
  const r = await setEnv(target, { token: "t", key: "NEW", value: "s3cret", environment: "production", apiFn });
  assert.equal(r.created, true);
  const post = calls.find((c) => c.method === "POST");
  assert.deepEqual(post.body, { key: "NEW", value: "s3cret", environment: "production" });
  assert.ok(!calls.some((c) => c.path.includes("s3cret")), "the value never appears in a URL");
  const up = await setEnv(target, { token: "t", key: "OLD", value: "v2", environment: "production", replace: true, apiFn });
  assert.equal(up.created, false);
});

test("function targets send no environment; removeEnv confirms in the query", async () => {
  const calls = [];
  const apiFn = async (path, opts = {}) => (calls.push({ path, ...opts }), opts.method ? { ok: true } : { variables: [] });
  const fnTarget = { base: "/v1/functions/f1/env", isFunction: true };
  await setEnv(fnTarget, { token: "t", key: "K", value: "v", environment: "production", apiFn });
  assert.deepEqual(calls.at(-1).body, { key: "K", value: "v" });
  await removeEnv({ base: `/v1/sites/${SITE}/env`, isFunction: false }, { token: "t", key: "K", environment: "preview", apiFn });
  assert.equal(calls.at(-1).path, `/v1/sites/${SITE}/env/K?confirm=true&environment=preview`);
  assert.equal(calls.at(-1).method, "DELETE");
  assert.deepEqual(await listEnv({ base: "/x" }, { token: "t", environment: "preview", apiFn: async () => ({ variables: [{ key: "A", environment: "production" }, { key: "B", environment: "preview" }] }) }), [{ key: "B", environment: "preview" }]);
});
