import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** An OAuth2-protected CRM for tests and the demo. `failures` are answered before it recovers. */
export class FakeCrm {
  readonly contacts = new Map<string, Record<string, unknown>>();
  readonly failures: { status: number; retryAfter?: string }[] = [];
  tokensIssued = 0;
  writes = 0;
  #valid = "";
  readonly #seen = new Set<string>();
  readonly #server: Server;

  constructor() {
    this.#server = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      const reply = (status: number, data: unknown, headers = {}) =>
        res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(data));
      if (req.url === "/token") {
        if (new URLSearchParams(body).get("client_secret") !== "s3cret") return reply(401, {});
        this.#valid = `token-${++this.tokensIssued}`;
        return reply(200, { access_token: this.#valid, expires_in: 3600 });
      }
      if (req.headers.authorization !== `Bearer ${this.#valid}`) return reply(401, {});
      const failure = this.failures.shift();
      if (failure) {
        return reply(failure.status, {}, failure.retryAfter ? { "retry-after": failure.retryAfter } : {});
      }
      const key = String(req.headers["idempotency-key"]);
      if (!this.#seen.has(key)) {
        this.#seen.add(key);
        this.writes++;
        this.contacts.set(decodeURIComponent((req.url ?? "").replace("/contacts/", "")), JSON.parse(body));
      }
      return reply(200, {});
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  revokeTokens(): void {
    this.#valid = "revoked";
  }

  stop(): void {
    this.#server.close();
    this.#server.closeAllConnections();
  }
}
