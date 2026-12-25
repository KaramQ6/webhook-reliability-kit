/** A failure that may succeed later: timeout, 429, 5xx. */
export class RetryableError extends Error {
  readonly retryAfterMs: number | undefined;
  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

/** A failure that will repeat every time, such as a rejected payload. */
export class PermanentError extends Error {}
