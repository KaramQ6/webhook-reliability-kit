import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { jwtVerify } from "jose";
import { parseLead } from "./lead.ts";
import type { Queue, Status } from "./queue.ts";
import type { RateLimiter } from "./ratelimit.ts";
import { verify } from "./signature.ts";

const MAX_BODY = 64 * 1024;
const STATUSES: ReadonlySet<string> = new Set<Status>(["queued", "running", "waiting_approval", "done", "dead"]);

export interface ServerDeps {
  readonly queue: Queue;
  readonly limiter: RateLimiter;
  readonly webhookSecret: string;
  readonly jwtSecret: string;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createApi(deps: ServerDeps): Server {
  return createServer((req, res) => {
    route(req, deps).then(
      ({ status, body }) => send(res, status, body),
      (error: unknown) => {
        if (error instanceof HttpError) return send(res, error.status, { error: error.message });
        process.stderr.write(`${JSON.stringify({ level: "error", message: String(error) })}\n`);
        return send(res, 500, { error: "internal error" });
      },
    );
  });
}

async function route(req: IncomingMessage, deps: ServerDeps): Promise<{ status: number; body: unknown }> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const target = `${req.method} ${url.pathname}`;
  if (target === "GET /health") return { status: 200, body: { status: "ok" } };
  if (target === "POST /webhooks/leads") return receive(req, deps);
  if (target === "GET /metrics") {
    await authorize(req, deps.jwtSecret, "jobs:read");
    return { status: 200, body: metrics(deps.queue) };
  }
  if (target === "GET /jobs") {
    await authorize(req, deps.jwtSecret, "jobs:read");
    const status = url.searchParams.get("status") ?? "dead";
    if (!STATUSES.has(status)) throw new HttpError(400, "unknown status");
    return { status: 200, body: deps.queue.list(status as Status) };
  }
  const action = /^POST \/jobs\/(\d{1,15})\/(approve|replay)$/.exec(target);
  if (action) {
    await authorize(req, deps.jwtSecret, "jobs:write");
    const id = Number(action[1]);
    const changed = action[2] === "approve" ? deps.queue.approve(id, Date.now()) : deps.queue.replay(id, Date.now());
    if (!changed) throw new HttpError(409, "job is not in a state that allows this");
    return { status: 202, body: { id } };
  }
  throw new HttpError(404, "not found");
}

async function receive(req: IncomingMessage, deps: ServerDeps): Promise<{ status: number; body: unknown }> {
  if (!deps.limiter.allow(req.socket.remoteAddress ?? "unknown", Date.now())) {
    throw new HttpError(429, "too many requests");
  }
  const body = await readBody(req);
  // The signature covers the raw bytes, so check it before parsing anything.
  if (!verify(header(req, "x-signature"), body, deps.webhookSecret, Date.now())) {
    throw new HttpError(401, "invalid signature");
  }
  const key = header(req, "idempotency-key");
  if (!key || key.length > 200) throw new HttpError(400, "Idempotency-Key header is required");
  const lead = parseLead(body);
  if (typeof lead === "string") throw new HttpError(422, lead);
  return { status: 202, body: deps.queue.enqueue(key, JSON.stringify(lead), Date.now()) };
}

async function authorize(req: IncomingMessage, secret: string, scope: string): Promise<void> {
  const token = /^Bearer (\S+)$/.exec(header(req, "authorization"))?.[1];
  if (!token) throw new HttpError(401, "missing bearer token");
  let granted: unknown;
  try {
    // Pinning the algorithm blocks tokens that pick a weaker one, such as "none".
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
      algorithms: ["HS256"],
      audience: "webhook-reliability-kit",
      requiredClaims: ["exp"],
    });
    granted = payload.scope;
  } catch {
    throw new HttpError(401, "invalid token");
  }
  if (typeof granted !== "string" || !granted.split(" ").includes(scope)) {
    throw new HttpError(403, `scope ${scope} is required`);
  }
}

function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  return typeof value === "string" ? value : "";
}

async function readBody(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > MAX_BODY) throw new HttpError(413, "body is too large");
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** Prometheus text format. */
function metrics(queue: Queue): string {
  const rows = Object.entries(queue.counts()).map(([status, n]) => `jobs{status="${status}"} ${n}`);
  return `# TYPE jobs gauge\n${rows.join("\n")}\n`;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = typeof body === "string";
  res.writeHead(status, { "content-type": text ? "text/plain; version=0.0.4" : "application/json" });
  res.end(text ? body : JSON.stringify(body));
}
