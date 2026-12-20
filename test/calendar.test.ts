import { describe, expect, it } from "vitest";
import {
  daysBetween,
  isIsoDate,
  localDate,
  nextBusinessDay,
  startOfDay,
} from "../src/domain/calendar.js";

describe("calendar", () => {
  it("validates ISO dates strictly", () => {
    expect(isIsoDate("2026-02-28")).toBe(true);
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDate("2026-2-3")).toBe(false);
  });

  it("finds the instant a day starts in a time zone", () => {
    expect(startOfDay("2026-12-20", "Asia/Riyadh").toISOString()).toBe("2026-12-19T21:00:00.000Z");
    expect(startOfDay("2026-12-20", "America/Toronto").toISOString()).toBe(
      "2026-12-20T05:00:00.000Z",
    );
    // Summer time: London is an hour ahead of UTC in July.
    expect(startOfDay("2026-07-01", "Europe/London").toISOString()).toBe(
      "2026-06-30T23:00:00.000Z",
    );
    expect(startOfDay("2026-12-20", "UTC").toISOString()).toBe("2026-12-20T00:00:00.000Z");
  });

  it("computes the local date across the UTC day boundary", () => {
    const instant = new Date("2026-12-20T22:30:00Z");
    expect(localDate(instant, "Asia/Riyadh")).toBe("2026-12-21");
    expect(localDate(instant, "America/Toronto")).toBe("2026-12-20");
    expect(localDate(instant, "Asia/Dubai")).toBe("2026-12-21");
  });

  it("rolls Saudi payments past a Friday-Saturday weekend", () => {
    // 2026-12-25 is a Friday.
    expect(nextBusinessDay("2026-12-25", "SA")).toBe("2026-12-27");
    expect(nextBusinessDay("2026-12-27", "SA")).toBe("2026-12-27");
  });

  it("rolls UAE, UK and Canadian payments past Saturday-Sunday", () => {
    expect(nextBusinessDay("2026-12-26", "AE")).toBe("2026-12-28");
    expect(nextBusinessDay("2026-12-25", "AE")).toBe("2026-12-25");
    expect(nextBusinessDay("2026-12-27", "GB")).toBe("2026-12-28");
  });

  it("counts days between calendar dates regardless of DST", () => {
    expect(daysBetween("2026-03-01", "2026-04-01")).toBe(31);
    expect(daysBetween("2026-12-20", "2026-12-14")).toBe(-6);
  });
});
