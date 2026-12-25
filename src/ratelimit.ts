/** Token bucket per client: `burst` requests at once, refilled at `perSecond`. */
export class RateLimiter {
  readonly #perSecond: number;
  readonly #burst: number;
  readonly #buckets = new Map<string, { tokens: number; at: number }>();

  constructor(perSecond: number, burst: number) {
    this.#perSecond = perSecond;
    this.#burst = burst;
  }

  allow(client: string, now: number): boolean {
    if (this.#buckets.size > 10_000) this.#dropFull(now);
    const old = this.#buckets.get(client) ?? { tokens: this.#burst, at: now };
    const tokens = this.#refilled(old, now);
    const allowed = tokens >= 1;
    this.#buckets.set(client, { tokens: allowed ? tokens - 1 : tokens, at: now });
    return allowed;
  }

  #refilled(bucket: { tokens: number; at: number }, now: number): number {
    return Math.min(this.#burst, bucket.tokens + ((now - bucket.at) / 1000) * this.#perSecond);
  }

  /** A full bucket equals no bucket, so removing it changes nothing. */
  #dropFull(now: number): void {
    for (const [client, bucket] of this.#buckets) {
      if (this.#refilled(bucket, now) >= this.#burst) this.#buckets.delete(client);
    }
  }
}
