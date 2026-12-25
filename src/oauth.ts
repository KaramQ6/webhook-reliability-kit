import { PermanentError, RetryableError } from "./errors.ts";

export interface OAuthConfig {
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** OAuth2 client credentials with a cached token and a single refresh at a time. */
export class TokenSource {
  readonly #config: OAuthConfig;
  #current: { value: string; expiresAt: number } | undefined;
  #refreshing: Promise<string> | undefined;

  constructor(config: OAuthConfig) {
    this.#config = config;
  }

  async token(): Promise<string> {
    if (this.#current && Date.now() < this.#current.expiresAt) return this.#current.value;
    // Callers that arrive during a refresh share it instead of starting their own.
    this.#refreshing ??= this.#refresh().finally(() => {
      this.#refreshing = undefined;
    });
    return this.#refreshing;
  }

  /** Forget a token the server refused. Ignored when a newer one is already in place. */
  invalidate(value: string): void {
    if (this.#current?.value === value) this.#current = undefined;
  }

  async #refresh(): Promise<string> {
    const { tokenUrl, clientId, clientSecret } = this.#config;
    const response = await request(tokenUrl, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });
    if (!response.ok) throw failure("token endpoint", response);
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string") throw new PermanentError("token response has no token");
    const seconds = typeof body.expires_in === "number" ? body.expires_in : 300;
    // Renew early so a token does not expire on its way to the server.
    this.#current = { value: body.access_token, expiresAt: Date.now() + (seconds - 30) * 1000 };
    return body.access_token;
  }
}

/** fetch with a timeout, where network trouble becomes a RetryableError. */
export async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    throw new RetryableError(`network: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function failure(what: string, response: Response): Error {
  const message = `${what} answered ${response.status}`;
  if (response.status !== 429 && response.status < 500) return new PermanentError(message);
  const seconds = Number(response.headers.get("retry-after") ?? Number.NaN);
  return new RetryableError(message, Number.isFinite(seconds) ? seconds * 1000 : undefined);
}
