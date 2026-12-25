import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLead, redact } from "../src/lead.ts";
import { DEFAULTS, Queue } from "../src/queue.ts";
import { RateLimiter } from "../src/ratelimit.ts";
import { sign, verify } from "../src/signature.ts";
import { triage } from "../src/triage.ts";

const NOW = 1_800_000_000_000;

test("signature: accepts the original and rejects every change", () => {
  const header = sign("{}", "secret", NOW);
  assert.equal(verify(header, "{}", "secret", NOW), true);
  assert.equal(verify(header, "{ }", "secret", NOW), false);
  assert.equal(verify(header, "{}", "other", NOW), false);
  assert.equal(verify(header, "{}", "secret", NOW + 301_000), false, "replayed later");
  assert.equal(verify(header.replace("t=1", "t=2"), "{}", "secret", NOW), false);
  for (const bad of ["", "t=1", "t=1,v1=zz", `v1=${"0".repeat(64)}`]) {
    assert.equal(verify(bad, "{}", "secret", NOW), false);
  }
});

test("parseLead: validates and normalizes", () => {
  const good = { email: "Sara@Example.com", name: " سارة ", message: "مرحبا" };
  assert.deepEqual(parseLead(JSON.stringify(good)), { email: "sara@example.com", name: "سارة", message: "مرحبا" });
  for (const bad of ["", "null", "[]", '{"email":"x"}', JSON.stringify({ ...good, name: " " })]) {
    assert.equal(typeof parseLead(bad), "string", bad);
  }
});

test("redact: hides contact details in both digit systems", () => {
  const text = redact("راسلني a@b.co أو 0790 000 000 أو ٠٧٩٠٠٠٠٠٠٠ بخصوص طلب 42");
  assert.equal(text, "راسلني [email] أو [phone] أو [phone] بخصوص طلب 42");
});

const lead = (message: string) => ({ email: "a@b.co", name: "A", message });

test("triage: model, then rules, then a person", async () => {
  const says = (text: string) => async () => text;
  assert.deepEqual(await triage(lead("x"), says('{"intent":"spam","confidence":0.9}')), {
    intent: "spam", source: "model", needsHuman: false,
  });
  assert.equal((await triage(lead("x"), says('{"intent":"sales","confidence":0.4}'))).needsHuman, true);
  for (const broken of ["oops", "null", '{"intent":"admin","confidence":1}', '{"intent":"sales","confidence":"1"}']) {
    const result = await triage(lead("what is the price?"), says(broken));
    assert.deepEqual(result, { intent: "sales", source: "rules", needsHuman: false }, broken);
  }
  assert.equal((await triage(lead("هلا"), undefined)).needsHuman, true);
});

test("triage: contact details never reach the model", async () => {
  let seen = "";
  await triage(lead("call 0790000000 or me@x.com"), async (prompt) => {
    seen = prompt;
    return "{}";
  });
  assert.doesNotMatch(seen, /0790000000|me@x\.com/);
});

test("rate limiter: allows a burst, then refills, per client", () => {
  const limiter = new RateLimiter(1, 2);
  assert.deepEqual([1, 2, 3].map(() => limiter.allow("a", 0)), [true, true, false]);
  assert.equal(limiter.allow("b", 0), true);
  assert.equal(limiter.allow("a", 1000), true);
  assert.equal(limiter.allow("a", 1000), false);
});

function queue(t: { after(fn: () => void): void }): Queue {
  const q = new Queue(":memory:", DEFAULTS);
  t.after(() => q.close());
  return q;
}

test("queue: the same key is stored once", (t) => {
  const q = queue(t);
  const first = q.enqueue("k", "1", NOW);
  assert.deepEqual(q.enqueue("k", "2", NOW), { id: first.id, duplicate: true });
  assert.equal(q.claim(NOW)?.payload, "1");
  assert.equal(q.claim(NOW), undefined);
});

test("queue: backs off longer each time, then dead-letters, then replays", (t) => {
  const q = queue(t);
  const { id } = q.enqueue("k", "x", NOW);
  let now = NOW;
  for (let attempt = 1; attempt < DEFAULTS.maxAttempts; attempt++) {
    const job = q.claim(now);
    assert.ok(job);
    assert.equal(q.fail(job, "down", now, {}), "queued");
    const ceiling = 1000 * 2 ** (attempt - 1);
    assert.equal(q.claim(now + ceiling / 2 - 1), undefined, "came back too early");
    now += ceiling + 1;
  }
  const last = q.claim(now);
  assert.ok(last);
  assert.equal(q.fail(last, "down", now, {}), "dead");
  assert.deepEqual(q.list("dead"), [{ id, status: "dead", attempts: 5, lastError: "down" }]);
  assert.equal(q.replay(id, now), true);
  assert.equal(q.claim(now)?.attempts, 1);
});

test("queue: honours Retry-After", (t) => {
  const q = queue(t);
  q.enqueue("k", "x", NOW);
  const job = q.claim(NOW);
  assert.ok(job);
  q.fail(job, "429", NOW, { afterMs: 30_000 });
  assert.equal(q.claim(NOW + 29_999), undefined);
  assert.ok(q.claim(NOW + 30_000));
});

test("queue: a worker that lost its lease cannot settle the job", (t) => {
  const q = queue(t);
  q.enqueue("k", "x", NOW);
  const slow = q.claim(NOW);
  const fresh = q.claim(NOW + DEFAULTS.leaseMs);
  assert.ok(slow && fresh);
  assert.equal(q.complete(slow), false);
  assert.equal(q.complete(fresh), true);
});

test("queue: an old worker cannot settle a replayed job", (t) => {
  const q = queue(t);
  const { id } = q.enqueue("k", "x", NOW);
  const old = q.claim(NOW);
  const second = q.claim(NOW + DEFAULTS.leaseMs);
  assert.ok(old && second);
  q.fail(second, "bad", NOW, false);
  q.replay(id, NOW);
  assert.equal(q.claim(NOW)?.attempts, old.attempts);
  assert.equal(q.complete(old), false);
});

test("queue: a job that keeps killing its worker is dead-lettered", (t) => {
  const q = queue(t);
  q.enqueue("k", "x", NOW);
  let now = NOW;
  for (let i = 0; i < DEFAULTS.maxAttempts; i++, now += DEFAULTS.leaseMs) assert.ok(q.claim(now));
  assert.equal(q.claim(now), undefined);
  assert.equal(q.counts().dead, 1);
});
