import { DatabaseSync } from "node:sqlite";

export type Status = "queued" | "running" | "waiting_approval" | "done" | "dead";

export interface Job {
  readonly id: number;
  readonly payload: string;
  readonly attempts: number;
  readonly approved: boolean;
  /** Number of this claim. Never reset, so it identifies the current owner. */
  readonly claim: number;
}

export interface JobView {
  readonly id: number;
  readonly status: Status;
  readonly attempts: number;
  readonly lastError: string | null;
}

export interface QueueOptions {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** A job whose worker vanished becomes available again after this long. */
  readonly leaseMs: number;
}

export const DEFAULTS: QueueOptions = {
  maxAttempts: 5,
  baseDelayMs: 1_000,
  maxDelayMs: 300_000,
  leaseMs: 60_000,
};

/**
 * Durable queue in SQLite with at-least-once delivery.
 *
 * Every settle call names the claim it belongs to, so a slow worker that lost its lease
 * cannot overwrite the result of the worker that replaced it.
 */
export class Queue {
  readonly #db: DatabaseSync;
  readonly #options: QueueOptions;

  constructor(path: string, options: QueueOptions = DEFAULTS) {
    this.#options = options;
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0,
        approved INTEGER NOT NULL DEFAULT 0,
        claims INTEGER NOT NULL DEFAULT 0,
        run_at INTEGER NOT NULL,
        last_error TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS jobs_ready ON jobs (status, run_at);
    `);
  }

  /** Add a job once per key. A repeated key returns the first job. */
  enqueue(key: string, payload: string, now: number): { id: number; duplicate: boolean } {
    const added = this.#db
      .prepare("INSERT INTO jobs (idempotency_key, payload, run_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
      .run(key, payload, now);
    const row = this.#db.prepare("SELECT id FROM jobs WHERE idempotency_key = ?").get(key);
    return { id: Number(row?.id), duplicate: added.changes === 0 };
  }

  /** Take the oldest ready job. One UPDATE statement, so two workers never get the same one. */
  claim(now: number): Job | undefined {
    // A job that kills its worker never reaches fail(), so stop it here.
    this.#db
      .prepare(
        `UPDATE jobs SET status = 'dead', last_error = 'worker stopped during the last attempt'
         WHERE status = 'running' AND run_at <= ? AND attempts >= ?`,
      )
      .run(now, this.#options.maxAttempts);
    const row = this.#db
      .prepare(
        `UPDATE jobs SET status = 'running', attempts = attempts + 1, claims = claims + 1, run_at = ?
         WHERE id = (SELECT id FROM jobs WHERE status IN ('queued', 'running') AND run_at <= ?
                     ORDER BY run_at, id LIMIT 1)
         RETURNING id, payload, attempts, approved, claims`,
      )
      .get(now + this.#options.leaseMs, now);
    if (!row) return undefined;
    return {
      id: Number(row.id),
      payload: String(row.payload),
      attempts: Number(row.attempts),
      approved: row.approved === 1,
      claim: Number(row.claims),
    };
  }

  complete(job: Job): boolean {
    return this.#settle(job, "done", 0, null);
  }

  park(job: Job, reason: string): boolean {
    return this.#settle(job, "waiting_approval", 0, reason);
  }

  /** Schedule another attempt, or give up. `retryAfterMs` comes from the remote server. */
  fail(job: Job, error: string, now: number, retry: { afterMs?: number | undefined } | false): Status {
    const { maxAttempts, baseDelayMs, maxDelayMs } = this.#options;
    if (!retry || job.attempts >= maxAttempts) {
      this.#settle(job, "dead", 0, error);
      return "dead";
    }
    const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (job.attempts - 1));
    // Half fixed, half random: failed jobs must not all return in the same instant.
    const backoff = ceiling / 2 + Math.random() * (ceiling / 2);
    this.#settle(job, "queued", Math.ceil(now + Math.max(backoff, retry.afterMs ?? 0)), error);
    return "queued";
  }

  approve(id: number, now: number): boolean {
    return this.#requeue(id, "waiting_approval", ", approved = 1", now);
  }

  replay(id: number, now: number): boolean {
    return this.#requeue(id, "dead", "", now);
  }

  list(status: Status, limit = 50): JobView[] {
    return this.#db
      .prepare("SELECT id, status, attempts, last_error FROM jobs WHERE status = ? ORDER BY id LIMIT ?")
      .all(status, limit)
      .map((r) => ({
        id: Number(r.id),
        status: r.status as Status,
        attempts: Number(r.attempts),
        lastError: r.last_error as string | null,
      }));
  }

  counts(): Record<Status, number> {
    const counts = { queued: 0, running: 0, waiting_approval: 0, done: 0, dead: 0 };
    for (const row of this.#db.prepare("SELECT status, count(*) AS n FROM jobs GROUP BY status").all()) {
      counts[row.status as Status] = Number(row.n);
    }
    return counts;
  }

  close(): void {
    this.#db.close();
  }

  #settle(job: Job, status: Status, runAt: number, error: string | null): boolean {
    const result = this.#db
      .prepare(
        `UPDATE jobs SET status = ?, run_at = ?, last_error = ?
         WHERE id = ? AND status = 'running' AND claims = ?`,
      )
      .run(status, runAt, error, job.id, job.claim);
    return result.changes === 1;
  }

  #requeue(id: number, from: Status, extra: "" | ", approved = 1", now: number): boolean {
    const result = this.#db
      .prepare(`UPDATE jobs SET status = 'queued', attempts = 0, run_at = ?${extra} WHERE id = ? AND status = ?`)
      .run(now, id, from);
    return result.changes === 1;
  }
}
