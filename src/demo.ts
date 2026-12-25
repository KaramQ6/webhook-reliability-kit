/** One lead through a CRM that fails twice. Needs no accounts and no network. */
import { HttpCrm } from "./crm.ts";
import { FakeCrm } from "./fake-crm.ts";
import { TokenSource } from "./oauth.ts";
import { DEFAULTS, Queue } from "./queue.ts";
import { runOnce } from "./worker.ts";

const remote = new FakeCrm();
remote.failures.push({ status: 503 }, { status: 429, retryAfter: "2" });
const url = await remote.start();
const tokens = new TokenSource({ tokenUrl: `${url}/token`, clientId: "demo", clientSecret: "s3cret" });
const deps = { queue: new Queue(":memory:", DEFAULTS), crm: new HttpCrm(url, tokens) };

const lead = JSON.stringify({ email: "sara@example.com", name: "Sara", message: "بدي عرض سعر" });
const start = Date.now();
console.log("enqueue        ", deps.queue.enqueue("form-1", lead, start));
console.log("enqueue again  ", deps.queue.enqueue("form-1", lead, start));

// The clock is simulated, so the demo does not wait for the real backoff.
for (let now = start; now < start + 60_000; now += 250) {
  const status = await runOnce(deps, now);
  if (status) console.log(`t+${String(now - start).padStart(5)} ms     `, status, deps.queue.list(status)[0]?.lastError ?? "");
  if (status === "done") break;
}
console.log("CRM contact    ", Object.fromEntries(remote.contacts));
console.log("CRM writes     ", remote.writes);
remote.stop();
deps.queue.close();
