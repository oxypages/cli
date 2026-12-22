import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "../src/api.js";
import { bodyFrom, cronAction, createCron, cronError, findJob, jobBody, limitsLine, listCron, parseHeaderArgs, parseNotify, resolveJob, runWords, titleFromUrl, updateCron } from "../src/cron.js";

const ID = "11111111-2222-3333-4444-555555555555";
const JOBS = [
  { id: ID, title: "Daily Digest" },
  { id: "22222222-2222-3333-4444-555555555555", title: "Ping" },
  { id: "33333333-2222-3333-4444-555555555555", title: "ping" },
];

test("findJob: by id or case-insensitive title; ambiguous titles list ids", () => {
  assert.equal(findJob(JOBS, ID).title, "Daily Digest");
  assert.equal(findJob(JOBS, "daily digest").id, ID);
  assert.throws(() => findJob(JOBS, "PING"), /2 cron jobs are called "PING".*22222222.*33333333/);
  assert.throws(() => findJob(JOBS, "nope"), /No cron job called "nope"/);
  assert.throws(() => findJob(JOBS, ""), /Name the cron job/);
});

test("resolveJob: a UUID needs no list call", async () => {
  let called = false;
  const r = await resolveJob(ID.toUpperCase(), { token: "t", apiFn: async () => ((called = true), { jobs: [] }) });
  assert.equal(r.id, ID);
  assert.equal(called, false);
  const byTitle = await resolveJob("Daily Digest", { token: "t", apiFn: async () => ({ jobs: JOBS }) });
  assert.equal(byTitle.id, ID);
});

test("parseHeaderArgs: a bare name asks hidden; secret-looking names refuse a value on the command line", () => {
  assert.deepEqual(parseHeaderArgs(["Authorization"]), [{ name: "Authorization", value: null }]);
  assert.deepEqual(parseHeaderArgs(["X-Task: digest"]), [{ name: "X-Task", value: "digest" }]);
  for (const h of ["Authorization: Bearer abc", "X-Api-Key: abc", "X-Webhook-Token: t", "X-Signature: s", "Cookie: a=b"]) {
    assert.throws(() => parseHeaderArgs([h]), /Don't put the .* value on the command line/, h);
  }
  assert.throws(() => parseHeaderArgs(["A", "a"]), /given twice/);
  assert.throws(() => parseHeaderArgs([": x"]), /isn't a header/);
});

test("parseNotify: none, all, a list", () => {
  assert.equal(parseNotify(undefined), undefined);
  assert.deepEqual(parseNotify("none"), { off: false, failure: false, recovery: false });
  assert.deepEqual(parseNotify("all"), { off: true, failure: true, recovery: true });
  assert.deepEqual(parseNotify("switch-off,recovery"), { off: true, failure: false, recovery: true });
  assert.throws(() => parseNotify("sms"), /--notify takes/);
});

test("jobBody on create: defaults, title from the URL, body only with a body method", () => {
  const b = jobBody({ url: "https://example.com/tasks/cleanup", schedule: "@hourly", tz: "UTC" });
  assert.deepEqual(b, { title: "example.com/tasks/cleanup", url: "https://example.com/tasks/cleanup", method: "GET", headers: [], body: null, bodyType: null, schedule: "@hourly", timeZone: "UTC" });
  const p = jobBody({ url: "https://x.example/a", schedule: "0 9 * * *", tz: "Asia/Singapore", method: "post", timeout: "10", title: "Digest" }, { body: '{"a":1}', headers: [{ name: "Authorization", value: "Bearer s" }], notify: { off: true, failure: true, recovery: false } });
  assert.equal(p.method, "POST");
  assert.equal(p.bodyType, "json");
  assert.equal(p.timeoutS, 10);
  assert.deepEqual(p.headers, [{ name: "Authorization", value: "Bearer s" }]);
  assert.deepEqual(p.notify, { off: true, failure: true, recovery: false });
  assert.throws(() => jobBody({ schedule: "@hourly" }), /Give the URL/);
  assert.throws(() => jobBody({ url: "https://x.example" }), /Give a schedule/);
  assert.throws(() => jobBody({ url: "https://x.example", schedule: "@daily", method: "TRACE" }), /--method/);
  assert.throws(() => jobBody({ url: "https://x.example", schedule: "@daily", timeout: "1.5" }), /--timeout/);
  assert.throws(() => jobBody({ url: "https://x.example", schedule: "@daily", "body-type": "xml" }), /--body-type/);
});

test("jobBody on update: keeps everything not given, saved headers go back with value null", () => {
  const existing = {
    id: ID,
    title: "Digest",
    url: "https://x.example/a",
    method: "POST",
    headerNames: ["Authorization", "X-Task"],
    body: '{"a":1}',
    bodyType: "json",
    timeoutS: 20,
    schedule: "0 9 * * *",
    timeZone: "Asia/Singapore",
    notify: { off: true, failure: false, recovery: false },
  };
  const same = jobBody({}, { existing });
  assert.deepEqual(same, {
    title: "Digest",
    url: "https://x.example/a",
    method: "POST",
    headers: [
      { name: "Authorization", value: null },
      { name: "X-Task", value: null },
    ],
    body: '{"a":1}',
    bodyType: "json",
    timeoutS: 20,
    schedule: "0 9 * * *",
    timeZone: "Asia/Singapore",
    notify: { off: true, failure: false, recovery: false },
  });
  const changed = jobBody({ schedule: "@daily" }, { existing, headers: [{ name: "authorization", value: "Bearer new" }], removeHeaders: ["X-Task"] });
  assert.deepEqual(changed.headers, [{ name: "authorization", value: "Bearer new" }]);
  assert.equal(changed.schedule, "@daily");
  const get = jobBody({ method: "GET" }, { existing });
  assert.equal(get.body, null);
  assert.equal(get.bodyType, null);
  assert.equal(jobBody({}, { existing, body: "" }).body, null);
  assert.throws(() => jobBody({}, { existing, removeHeaders: ["X-Nope"] }), /no X-Nope header/);
});

test("bodyFrom: --body or --body-file, not both", () => {
  assert.equal(bodyFrom({ body: "x" }), "x");
  assert.equal(bodyFrom({ "body-file": "f.json" }, () => "{}"), "{}");
  assert.equal(bodyFrom({}), undefined);
  assert.throws(() => bodyFrom({ body: "x", "body-file": "f" }), /not both/);
});

test("calls: paths, methods, header values only in the POST body", async () => {
  const calls = [];
  const apiFn = async (path, opts = {}) => (calls.push({ path, ...opts }), { ok: true, job: { id: ID }, jobs: [] });
  await listCron({ token: "t", apiFn });
  await createCron({ title: "a", headers: [{ name: "Authorization", value: "Bearer s3cret" }] }, { token: "t", apiFn });
  await updateCron(ID, { title: "b" }, { token: "t", apiFn });
  for (const a of ["run", "pause", "resume", "delete"]) await cronAction(ID, a, { token: "t", apiFn });
  assert.deepEqual(
    calls.map((c) => `${c.method ?? "GET"} ${c.path}`),
    ["GET /v1/cron-jobs", "POST /v1/cron-jobs", `POST /v1/cron-jobs/${ID}`, `POST /v1/cron-jobs/${ID}/run`, `POST /v1/cron-jobs/${ID}/pause`, `POST /v1/cron-jobs/${ID}/resume`, `POST /v1/cron-jobs/${ID}/delete`],
  );
  assert.ok(!calls.some((c) => c.path.includes("s3cret")), "a header value never appears in a URL");
});

test("refusals keep the API's words and get an absolute Upgrade link", async () => {
  const apiFn = async () => {
    throw new ApiError("Your Functions plan allows 3 cron jobs, and this account has 3.", 403, "limit", { ok: false, code: "limit", upgradeHref: "/billing?tab=plan&product=functions" });
  };
  await assert.rejects(createCron({}, { token: "t", apiFn }), (e) => e.message === "Your Functions plan allows 3 cron jobs, and this account has 3. Upgrade: https://app.oxypages.com/billing?tab=plan&product=functions" && e.code === "limit");
  const plain = new ApiError("Cron job not found.", 404, null, { ok: false });
  assert.equal(cronError(plain), plain);
});

test("words: runs, limits line, title", () => {
  assert.equal(runWords({ outcome: "ok", status: 200, durationMs: 312 }), "Succeeded 200 in 312 ms");
  assert.equal(runWords({ outcome: "timeout", status: null, durationMs: 30000, error: "No answer within 30 seconds." }), "Timed Out in 30000 ms: No answer within 30 seconds.");
  assert.equal(limitsLine({ jobs: [{}], limits: { jobs: 3, tier: "free", everyWords: "every hour" }, usage: { runsThisMonth: 1 } }), "1 of 3 cron jobs on your Free Functions plan, at most every hour. 1 run this month.");
  assert.equal(
    limitsLine({ jobs: [{}], limits: { jobs: 3, tier: "free", everyWords: "every hour", runsMonth: 3000 }, usage: { runsThisMonth: 7 }, accountLimit: { runsMonth: 3000, used: 1200 } }),
    "1 of 3 cron jobs on your Free Functions plan, at most every hour. 1,200 of 3,000 runs this month.",
  );
  assert.equal(
    limitsLine({ jobs: [], limits: { jobs: 3, tier: "free", everyWords: "every hour", runsMonth: 3000 }, usage: { runsThisMonth: 7 }, accountLimit: { runsMonth: 3000, used: null } }),
    "0 of 3 cron jobs on your Free Functions plan, at most every hour. 7 of 3,000 runs this month.",
  );
  assert.equal(titleFromUrl("https://example.com/"), "example.com");
});
