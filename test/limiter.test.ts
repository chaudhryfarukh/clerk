import { describe, expect, it } from "vitest";
import { Limiter } from "../src/limiter.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Lets every pending promise callback run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("Limiter", () => {
  it("runs at most `limit` tasks and starts the rest in arrival order", async () => {
    const limiter = new Limiter(2);
    const gates = [deferred(), deferred(), deferred(), deferred()];
    const started: number[] = [];
    const results = gates.map((gate, i) =>
      limiter.run(async () => {
        started.push(i);
        await gate.promise;
        return i;
      }),
    );
    await settle();
    expect(started).toEqual([0, 1]);
    expect([limiter.active, limiter.queued]).toEqual([2, 2]);

    gates[1]?.resolve();
    await settle();
    expect(started).toEqual([0, 1, 2]);

    for (const gate of gates) gate.resolve();
    expect(await Promise.all(results)).toEqual([0, 1, 2, 3]);
    expect([limiter.active, limiter.queued]).toEqual([0, 0]);
  });

  it("frees the slot when a task fails, synchronously or not", async () => {
    const limiter = new Limiter(1);
    const throwsNow = limiter.run((): Promise<never> => {
      throw new Error("sync");
    });
    const rejects = limiter.run(() => Promise.reject(new Error("async")));
    const after = limiter.run(() => Promise.resolve("ran"));
    await expect(throwsNow).rejects.toThrow("sync");
    await expect(rejects).rejects.toThrow("async");
    expect(await after).toBe("ran");
    expect(limiter.active).toBe(0);
  });

  it("refuses a limit below one", () => {
    expect(() => new Limiter(0)).toThrow(RangeError);
    expect(() => new Limiter(1.5)).toThrow(RangeError);
  });
});
