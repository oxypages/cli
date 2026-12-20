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

/* Shared variables (2026-12-21, not released). */
import { linkShared, linkTargetId, removeShared, resolveLinks, setShared, sharedEnvironments, unlinkShared } from "../src/env.js";

test("sharedEnvironments: both by default, one when named, no development", () => {
  assert.deepEqual(sharedEnvironments(undefined), { environments: ["production", "preview"] });
  assert.deepEqual(sharedEnvironments("preview"), { environments: ["preview"] });
  assert.match(sharedEnvironments("development").error, /no development/);
});

test("resolveLinks: all, projects by subdomain/name, functions by name, unknown refused", () => {
  const sites = [{ id: SITE, subdomain: "site-abc", name: "shop" }];
  const fns = [{ id: "f1", name: "hello", host: "function-abcd1234.myoxypages.com" }];
  assert.deepEqual(resolveLinks("ALL", sites, fns), { link: "all" });
  assert.deepEqual(resolveLinks("site-abc, hello,shop", sites, fns), { link: [SITE, "f1"] });
  assert.match(resolveLinks("nope", sites, fns).error, /No project or Edge Function called "nope"/);
  assert.deepEqual(resolveLinks(undefined, sites, fns), { link: [] });
});

test("setShared: add refuses an existing name, update keeps its environments, value only in the POST body", async () => {
  const calls = [];
  const vars = [{ key: "STRIPE_KEY", kind: "secret", environments: ["production"], linkAll: true }];
  const apiFn = async (path, opts = {}) => {
    calls.push({ path, method: opts.method ?? "GET", body: opts.body });
    return path === "/v1/env/shared" && !opts.method ? { variables: vars, sites: [] } : { ok: true, kind: "secret" };
  };
  await assert.rejects(setShared({ token: "t", key: "STRIPE_KEY", value: "v1", environments: ["production", "preview"], link: [], apiFn }), /already shared/);
  await assert.rejects(setShared({ token: "t", key: "NEW", value: "v1", environments: ["production"], link: [], replace: true, apiFn }), /isn't shared yet/);
  const r = await setShared({ token: "t", key: "STRIPE_KEY", value: "s3cret", environments: ["production", "preview"], link: [], replace: true, apiFn });
  assert.equal(r.created, false);
  const post = calls.find((c) => c.method === "POST");
  assert.deepEqual(post.body.environments, ["production"]);
  for (const c of calls) assert.ok(!c.path.includes("s3cret"));
});

test("link/unlink/remove shared: paths, confirm, the site id in the body", async () => {
  const calls = [];
  const apiFn = async (path, opts = {}) => (calls.push({ path, method: opts.method, body: opts.body }), { ok: true });
  await linkShared({ token: "t", key: "STRIPE_KEY", siteId: SITE, apiFn });
  await linkShared({ token: "t", key: "STRIPE_KEY", all: true, environment: "preview", apiFn });
  await unlinkShared({ token: "t", key: "STRIPE_KEY", siteId: SITE, apiFn });
  await removeShared({ token: "t", key: "STRIPE_KEY", apiFn });
  assert.deepEqual(calls[0], { path: "/v1/env/shared/STRIPE_KEY/link", method: "POST", body: { site_ids: [SITE] } });
  assert.deepEqual(calls[1], { path: "/v1/env/shared/STRIPE_KEY/link?environment=preview", method: "POST", body: { all: true } });
  assert.deepEqual(calls[2], { path: "/v1/env/shared/STRIPE_KEY/unlink?confirm=true", method: "POST", body: { site_id: SITE } });
  assert.deepEqual(calls[3], { path: "/v1/env/shared/STRIPE_KEY?confirm=true", method: "DELETE", body: undefined });
});

test("linkTargetId: the linked folder's project, or an Edge Function by name", async () => {
  const root = mkdtempSync(join(tmpdir(), "oxy-env-"));
  mkdirSync(join(root, ".oxypages"));
  writeFileSync(join(root, ".oxypages", "project.json"), JSON.stringify({ projectId: SITE, name: "shop" }));
  assert.deepEqual(await linkTargetId({ token: "t", root }), { id: SITE, label: "shop" });
  const apiFn = async () => ({ functions: [{ id: "f1", name: "hello", host: "function-abcd1234.myoxypages.com" }] });
  assert.equal((await linkTargetId({ token: "t", root, fn: "hello", apiFn })).id, "f1");
});
