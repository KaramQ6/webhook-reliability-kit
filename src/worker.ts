import type { Crm } from "./crm.ts";
import { RetryableError } from "./errors.ts";
import type { Lead } from "./lead.ts";
import type { Job, Queue, Status } from "./queue.ts";
import { type Complete, triage } from "./triage.ts";

export interface WorkerDeps {
  readonly queue: Queue;
  readonly crm: Crm;
  readonly complete?: Complete | undefined;
}

/** Process one ready job. Returns its new status, or undefined when nothing is ready. */
export async function runOnce({ queue, crm, complete }: WorkerDeps, now: number): Promise<Status | undefined> {
  const job = queue.claim(now);
  if (!job) return undefined;
  try {
    const status = await handle(job, crm, complete);
    if (status === "waiting_approval") queue.park(job, "triage is not sure");
    else queue.complete(job);
    return status;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const retry = error instanceof RetryableError ? { afterMs: error.retryAfterMs } : false;
    return queue.fail(job, message, now, retry);
  }
}

async function handle(job: Job, crm: Crm, complete: Complete | undefined): Promise<"done" | "waiting_approval"> {
  const lead = JSON.parse(job.payload) as Lead; // validated before it was queued
  const { intent, needsHuman } = await triage(lead, complete);
  if (needsHuman && !job.approved) return "waiting_approval";
  if (intent !== "spam") await crm.upsert({ ...lead, intent }, `job-${job.id}`);
  return "done";
}

/** Poll until aborted. The current job is finished before the promise resolves. */
export async function work(deps: WorkerDeps, signal: AbortSignal, idleMs = 500): Promise<void> {
  while (!signal.aborted) {
    if (await runOnce(deps, Date.now())) continue;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, idleMs);
      signal.addEventListener("abort", done);
    });
  }
}
