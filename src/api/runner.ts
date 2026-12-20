import { expiry, type Approval } from "../agent/tools.js";
import type { Clerk } from "../clerk.js";

/**
 * Executes runs in the background of the API process and keeps track of them so
 * shutdown can wait for in-flight work instead of cutting it off.
 */
export class Runner {
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly controller = new AbortController();

  constructor(private readonly clerk: Clerk) {}

  start(runId: string): void {
    this.track(runId, this.clerk.agent.run(runId, this.controller.signal));
  }

  resume(runId: string, approval: Approval): void {
    this.track(runId, this.clerk.agent.resume(runId, approval, this.controller.signal));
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

  get active(): number {
    return this.inflight.size;
  }

  /** Waits up to graceMs for running work, then aborts what is left. */
  async drain(graceMs: number): Promise<void> {
    const all = Promise.allSettled(this.inflight.values());
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        resolve("timeout");
      }, graceMs);
    });
    if ((await Promise.race([all, timedOut])) === "timeout") {
      this.clerk.log.warn({ runs: this.inflight.size }, "aborting runs still in progress");
      this.controller.abort();
      await all;
    }
    clearTimeout(timer);
  }

  private track(runId: string, work: Promise<unknown>): void {
    // Agent.run and Agent.resume record their own failures; nothing is left to catch here.
    const tracked = work.finally(() => this.inflight.delete(runId));
    this.inflight.set(runId, tracked);
  }
}
