import { expiry, type Approval } from "../agent/tools.js";
import type { Clerk } from "../clerk.js";
import { Limiter } from "../limiter.js";

/**
 * Executes runs in the background of the API process, at most
 * CLERK_MAX_CONCURRENT_RUNS at a time, and keeps track of them so shutdown can wait
 * for in-flight work instead of cutting it off.
 */
export class Runner {
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly controller = new AbortController();
  private readonly limiter: Limiter;

  constructor(private readonly clerk: Clerk) {
    this.limiter = new Limiter(clerk.config.maxConcurrentRuns);
  }

  start(runId: string): void {
    this.track(runId, () => this.clerk.agent.run(runId, this.controller.signal));
  }

  resume(runId: string, approval: Approval): void {
    this.track(runId, () => this.clerk.agent.resume(runId, approval, this.controller.signal));
  }

  /** Rejects runs that waited too long for a decision; returns their ids. */
  expireApprovals(): string[] {
    const { approvalTtlMs } = this.clerk.config;
    if (approvalTtlMs === null) return [];
    const expired = this.clerk.claimExpired();
    for (const runId of expired) this.resume(runId, expiry(approvalTtlMs));
    if (expired.length > 0) this.clerk.log.info({ runs: expired }, "approvals expired");
    return expired;
  }

  /** Resolves once the run's current segment has finished or paused. */
  async settled(runId: string): Promise<void> {
    await this.inflight.get(runId);
  }

  /** Runs executing now. */
  get active(): number {
    return this.limiter.active;
  }

  /** Runs accepted but waiting for a free slot. Their status already reads `running`. */
  get queued(): number {
    return this.limiter.queued;
  }

  /** Waits up to graceMs for running and queued work, then aborts what is left. */
  async drain(graceMs: number): Promise<void> {
    const all = Promise.allSettled(this.inflight.values());
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        resolve("timeout");
      }, graceMs);
    });
    if ((await Promise.race([all, timedOut])) === "timeout") {
      // Queued runs start with the aborted signal and fail as interrupted straight away,
      // keeping their checkpoint for a retry.
      this.clerk.log.warn({ runs: this.inflight.size }, "aborting runs still in progress");
      this.controller.abort();
      await all;
    }
    clearTimeout(timer);
  }

  private track(runId: string, work: () => Promise<unknown>): void {
    // Agent.run and Agent.resume record their own failures; nothing is left to catch here.
    const tracked = this.limiter.run(work).finally(() => this.inflight.delete(runId));
    this.inflight.set(runId, tracked);
  }
}
