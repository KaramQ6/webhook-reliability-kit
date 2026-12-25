import type { Lead } from "./lead.ts";
import { failure, request, type TokenSource } from "./oauth.ts";
import type { Intent } from "./triage.ts";

export interface Contact extends Lead {
  readonly intent: Intent;
}

export interface Crm {
  /** Must be safe to repeat with the same key. */
  upsert(contact: Contact, idempotencyKey: string): Promise<void>;
}

export class HttpCrm implements Crm {
  readonly #baseUrl: string;
  readonly #tokens: TokenSource;

  constructor(baseUrl: string, tokens: TokenSource) {
    this.#baseUrl = baseUrl;
    this.#tokens = tokens;
  }

  async upsert(contact: Contact, idempotencyKey: string): Promise<void> {
    const send = (token: string) =>
      request(`${this.#baseUrl}/contacts/${encodeURIComponent(contact.email)}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": idempotencyKey,
        },
        body: JSON.stringify(contact),
      });
    const token = await this.#tokens.token();
    let response = await send(token);
    if (response.status === 401) {
      // The token may have been revoked early. Try once with a new one, never in a loop.
      this.#tokens.invalidate(token);
      response = await send(await this.#tokens.token());
    }
    if (!response.ok) throw failure("CRM", response);
  }
}
