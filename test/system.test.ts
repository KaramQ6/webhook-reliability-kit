import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { SignJWT } from "jose";
import { HttpCrm } from "../src/crm.ts";
import { FakeCrm } from "../src/fake-crm.ts";
import { TokenSource } from "../src/oauth.ts";
import { DEFAULTS, Queue } from "../src/queue.ts";
import { RateLimiter } from "../src/ratelimit.ts";
import { createApi } from "../src/server.ts";
import { sign } from "../src/signature.ts";
import { runOnce, work } from "../src/worker.ts";

const JWT_SECRET = "a-test-secret-with-at-least-32-bytes";
const LEAD = { email: "sara@example.com", name: "Sara", message: "what is the price?" };

async function system(t: TestContext, burst = 100) {
  const remote = new FakeCrm();
  const url = await remote.start();
  const tokens = new TokenSource({ tokenUrl: `${url}/token`, clientId: "id", clientSecret: "s3cret" });
  const crm = new HttpCrm(url, tokens);
  const queue = new Queue(":memory:", { ...DEFAULTS, baseDelayMs: 1 });
  const api = createApi({ queue, limiter: new RateLimiter(0.001, burst), webhookSecret: "hook", jwtSecret: JWT_SECRET });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  t.after(() => {
    api.close();
    api.closeAllConnections();
    remote.stop();
    queue.close();
  });
  const post = (lead: unknown, key: string, signature?: string) => {
    const body = JSON.stringify(lead);
    return fetch(`${base}/webhooks/leads`, {
      method: "POST",
      body,
      headers: { "x-signature": signature ?? sign(body, "hook", Date.now()), "idempotency-key": key },
    });
  };
  return { remote, tokens, crm, queue, base, post };
}

const jwt = (scope: string, options: { exp?: string; aud?: string; secret?: string } = {}) =>
  new SignJWT({ scope })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(options.aud ?? "webhook-reliability-kit")
    .setExpirationTime(options.exp ?? "5m")
    .sign(new TextEncoder().encode(options.secret ?? JWT_SECRET));

test("a lead sent twice is written once", async (t) => {
  const s = await system(t);
  assert.equal((await s.post(LEAD, "k1")).status, 202);
  assert.deepEqual(await (await s.post(LEAD, "k1")).json(), { id: 1, duplicate: true });
  assert.equal(await runOnce(s, Date.now()), "done");
  assert.equal(await runOnce(s, Date.now()), undefined);
  assert.equal(s.remote.contacts.get(LEAD.email)?.intent, "sales");
  assert.equal(s.remote.writes, 1);
});

test("temporary CRM failures are retried until they pass", async (t) => {
  const s = await system(t);
  s.remote.failures.push({ status: 503 }, { status: 429, retryAfter: "0" });
  await s.post(LEAD, "k1");
  const stop = new AbortController();
  const working = work(s, stop.signal, 5);
  const deadline = Date.now() + 5000;
  while (s.queue.counts().done === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  stop.abort();
  await working;
  assert.equal(s.queue.list("done")[0]?.attempts, 3);
});

test("a rejected payload goes to dead letters at once and can be replayed over HTTP", async (t) => {
  const s = await system(t);
  s.remote.failures.push({ status: 400 });
  await s.post(LEAD, "k1");
  assert.equal(await runOnce(s, Date.now()), "dead");
  const headers = { authorization: `Bearer ${await jwt("jobs:read jobs:write")}` };
  const dead = (await (await fetch(`${s.base}/jobs?status=dead`, { headers })).json()) as { lastError: string }[];
  assert.equal(dead[0]?.lastError, "CRM answered 400");
  assert.equal((await fetch(`${s.base}/jobs/1/replay`, { method: "POST", headers })).status, 202);
  assert.equal(await runOnce(s, Date.now()), "done");
});

test("an unclear lead waits for a person", async (t) => {
  const s = await system(t);
  await s.post({ ...LEAD, message: "hello" }, "k1");
  assert.equal(await runOnce(s, Date.now()), "waiting_approval");
  assert.equal(s.remote.writes, 0);
  const headers = { authorization: `Bearer ${await jwt("jobs:write")}` };
  assert.equal((await fetch(`${s.base}/jobs/1/approve`, { method: "POST", headers })).status, 202);
  assert.equal(await runOnce(s, Date.now()), "done");
  assert.equal((await fetch(`${s.base}/jobs/1/approve`, { method: "POST", headers })).status, 409);
});

test("a revoked token is replaced once", async (t) => {
  const s = await system(t);
  await s.crm.upsert({ ...LEAD, intent: "sales" }, "a");
  s.remote.revokeTokens();
  await s.crm.upsert({ ...LEAD, intent: "sales" }, "b");
  assert.equal(s.remote.tokensIssued, 2);
});

test("parallel callers share one token request", async (t) => {
  const s = await system(t);
  await Promise.all(Array.from({ length: 10 }, () => s.tokens.token()));
  assert.equal(s.remote.tokensIssued, 1);
});

test("webhook input is refused with the right status", async (t) => {
  const s = await system(t);
  assert.equal((await s.post(LEAD, "k", "t=1,v1=00")).status, 401);
  assert.equal((await s.post({ email: "x" }, "k")).status, 422);
  assert.equal((await s.post(LEAD, "")).status, 400);
  assert.equal((await s.post({ ...LEAD, message: "x".repeat(70_000) }, "k")).status, 413);
  assert.equal(s.queue.counts().queued, 0);
});

test("the rate limit answers 429", async (t) => {
  const s = await system(t, 1);
  assert.equal((await s.post(LEAD, "a")).status, 202);
  assert.equal((await s.post(LEAD, "b")).status, 429);
});

test("admin routes check signature, expiry, audience and scope", async (t) => {
  const s = await system(t);
  const status = async (token?: string) =>
    (await fetch(`${s.base}/metrics`, token ? { headers: { authorization: `Bearer ${token}` } } : {})).status;
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const none = `${encode({ alg: "none" })}.${encode({ scope: "jobs:read", aud: "webhook-reliability-kit", exp: 9e9 })}.`;
  assert.equal(await status(), 401);
  assert.equal(await status(none), 401);
  assert.equal(await status(await jwt("jobs:read", { exp: "-1m" })), 401);
  assert.equal(await status(await jwt("jobs:read", { aud: "other" })), 401);
  assert.equal(await status(await jwt("jobs:read", { secret: "x".repeat(32) })), 401);
  assert.equal(await status(await jwt("jobs:write")), 403);
  assert.equal(await status(await jwt("jobs:read")), 200);
});
