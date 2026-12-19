import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deployFunctions, deployTargets, findFunction, formatEntry, localFunctions, nameProblem, newFunction } from "../src/functions.js";

const quiet = { step() {}, ok() {}, log() {}, warn() {}, bold: (s) => s, dim: (s) => s };
const ID_A = "11111111-1111-4111-8111-111111111111";

function withFetch(handler, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers?.authorization };
    calls.push(call);
    const [status, body] = handler(call);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return fn(calls).finally(() => (globalThis.fetch = real));
}

test("names follow the server's rule", () => {
  assert.equal(nameProblem("hello-world"), null);
  assert.match(nameProblem("Hello"), /lowercase/);
  assert.match(nameProblem("-x"), /lowercase/);
  assert.match(nameProblem(""), /name/);
});

test("new writes functions/<name>/index.js once, and deployTargets finds it", () => {
  const root = mkdtempSync(join(tmpdir(), "oxyfn-"));
  const file = newFunction(root, "hello");
  assert.match(readFileSync(file, "utf8"), /export default async function handler/);
  assert.match(readFileSync(file, "utf8"), /functions deploy hello/);
  assert.throws(() => newFunction(root, "hello"), /already exists/);
  mkdirSync(join(root, "functions", "other"), { recursive: true });
  writeFileSync(join(root, "functions", "other", "index.mjs"), "export default () => new Response('x')");
  mkdirSync(join(root, "functions", "empty"), { recursive: true });
  assert.deepEqual(localFunctions(root).map((f) => f.name), ["hello", "other"]);
  assert.deepEqual(deployTargets(root).map((t) => t.name), ["hello", "other"]);
  assert.equal(deployTargets(root, "other")[0].display, join("functions", "other", "index.mjs"));
  assert.throws(() => deployTargets(root, "missing"), /No functions\/missing\/index.js/);
  assert.throws(() => deployTargets(root, undefined, "x.js"), /name the function/);
  writeFileSync(join(root, "x.js"), "export default () => 1");
  assert.equal(deployTargets(root, "elsewhere", "x.js")[0].name, "elsewhere");
});

test("findFunction matches a name, an id or the address", () => {
  const list = [{ id: ID_A, name: "hello", host: "function-abcd1234.myoxypages.com" }];
  for (const ref of ["hello", ID_A, "function-abcd1234", "https://function-abcd1234.myoxypages.com/x"]) assert.equal(findFunction(list, ref)?.id, ID_A, ref);
  assert.equal(findFunction(list, "nope"), null);
});

test("deploy: an existing name gets a new version, a new name is created with its code", async () => {
  const root = mkdtempSync(join(tmpdir(), "oxyfn-"));
  newFunction(root, "hello");
  newFunction(root, "fresh");
  await withFetch(
    (c) => {
      if (c.method === "GET" && c.url.endsWith("/v1/functions")) return [200, { ok: true, enabled: true, functions: [{ id: ID_A, name: "hello", url: "https://function-aaaa.myoxypages.com", host: "function-aaaa.myoxypages.com" }] }];
      if (c.url.endsWith(`/v1/functions/${ID_A}/deploy`)) return [200, { ok: true, version: 4, url: "https://function-aaaa.myoxypages.com" }];
      if (c.method === "POST" && c.url.endsWith("/v1/functions")) return [200, { ok: true, function: { id: "new-id", name: c.body.name, url: "https://function-bbbb.myoxypages.com" }, deploy: { ok: true, version: 1, url: "https://function-bbbb.myoxypages.com" } }];
      return [404, { ok: false, error: "nope" }];
    },
    async (calls) => {
      const out = await deployFunctions(deployTargets(root), { token: "oxy_test", ui: quiet });
      assert.deepEqual(out.map((r) => [r.name, r.created, r.version]), [["fresh", true, 1], ["hello", false, 4]]);
      const create = calls.find((c) => c.method === "POST" && c.url.endsWith("/v1/functions"));
      assert.equal(create.body.name, "fresh");
      assert.match(create.body.code, /handler/);
      assert.equal(calls.filter((c) => c.method === "GET").length, 1, "the list is read once");
      assert.ok(calls.every((c) => c.auth === "Bearer oxy_test"));
    },
  );
});

test("deploy: the server's refusal comes through with its own words", async () => {
  const root = mkdtempSync(join(tmpdir(), "oxyfn-"));
  newFunction(root, "hello");
  await withFetch(
    (c) => (c.method === "GET" ? [200, { ok: true, functions: [{ id: ID_A, name: "hello", url: "u" }] }] : [400, { ok: false, error: "Imports aren't available in an Edge Function.", code: "imports" }]),
    async () => {
      await assert.rejects(deployFunctions(deployTargets(root, "hello"), { token: "t", ui: quiet }), /Imports aren't available/);
    },
  );
});

test("log entries read oldest line first with the exception last", () => {
  const lines = formatEntry({ ts: "2026-12-19T10:00:00Z", method: "GET", path: "/x", status: 500, durationMs: 12, deployment: 3, logs: [{ t: 1, l: "info", m: "hi" }], exception: { name: "TypeError", message: "boom" }, droppedLines: 0 });
  assert.equal(lines[0], "2026-12-19T10:00:00Z  GET /x  500  12 ms  v3");
  assert.equal(lines[1], "    info  hi");
  assert.equal(lines[2], "    error TypeError: boom");
});
