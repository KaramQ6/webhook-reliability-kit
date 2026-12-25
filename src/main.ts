import { HttpCrm } from "./crm.ts";
import { TokenSource } from "./oauth.ts";
import { httpComplete } from "./model.ts";
import { Queue } from "./queue.ts";
import { RateLimiter } from "./ratelimit.ts";
import { createApi } from "./server.ts";
import { work } from "./worker.ts";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const queue = new Queue(process.env.DB_PATH ?? "jobs.db");
const tokens = new TokenSource({
  tokenUrl: env("CRM_TOKEN_URL"),
  clientId: env("CRM_CLIENT_ID"),
  clientSecret: env("CRM_CLIENT_SECRET"),
});
const { LLM_BASE_URL: baseUrl, LLM_MODEL: model, LLM_API_KEY: apiKey } = process.env;
const complete = baseUrl && model ? httpComplete({ baseUrl, model, apiKey }) : undefined;

const server = createApi({
  queue,
  limiter: new RateLimiter(10, 50),
  webhookSecret: env("WEBHOOK_SECRET"),
  jwtSecret: env("JWT_SECRET"),
});
const stop = new AbortController();
const working = work({ queue, crm: new HttpCrm(env("CRM_BASE_URL"), tokens), complete }, stop.signal);
server.listen(Number(process.env.PORT ?? 8080));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    stop.abort();
    server.close();
    await working;
    queue.close();
  });
}
