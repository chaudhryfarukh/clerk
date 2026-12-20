import { beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/store/db.js";
import { ReviewerStore } from "../src/store/reviewers.js";

let db: Db;
let reviewers: ReviewerStore;

beforeEach(() => {
  db = openDb(":memory:");
  reviewers = new ReviewerStore(db);
});

describe("ReviewerStore", () => {
  it("issues a token once and stores only its hash", () => {
    const { reviewer, token } = reviewers.create("maha.alharbi", "reviewer");
    expect(token).toMatch(/^clerk_[A-Za-z0-9_-]{43}$/);
    expect(reviewer).toMatchObject({ name: "maha.alharbi", role: "reviewer", disabledAt: null });

    const stored = JSON.stringify(db.prepare("SELECT * FROM reviewers").all());
    expect(stored).not.toContain(token);
    expect(stored).not.toContain(token.slice(6));
    expect(reviewers.authenticate(token)?.id).toBe(reviewer.id);
  });

  it("rejects unknown, malformed and near-miss tokens", () => {
    const { token } = reviewers.create("omar.khalil", "admin");
    expect(reviewers.authenticate("")).toBeUndefined();
    expect(reviewers.authenticate("s3cret")).toBeUndefined();
    expect(reviewers.authenticate(`${token.slice(0, -1)}x`)).toBeUndefined();
    expect(reviewers.authenticate(`${token} `)).toBeUndefined();
  });

  it("rotates a token so only the new one works", () => {
    const { token } = reviewers.create("maha.alharbi", "reviewer");
    const next = reviewers.rotate("maha.alharbi");
    expect(next).not.toBe(token);
    expect(reviewers.authenticate(token)).toBeUndefined();
    expect(reviewers.authenticate(next)?.name).toBe("maha.alharbi");
  });

  it("disables a reviewer without deleting them", () => {
    const { reviewer, token } = reviewers.create("maha.alharbi", "reviewer");
    reviewers.disable("maha.alharbi");
    expect(reviewers.authenticate(token)).toBeUndefined();
    expect(reviewers.get(reviewer.id)?.disabledAt).not.toBeNull();
    expect(() => reviewers.rotate("maha.alharbi")).toThrow(/is disabled/);
  });

  it("keeps names unique regardless of case and validates them", () => {
    reviewers.create("Maha.Alharbi", "reviewer");
    expect(() => reviewers.create("maha.alharbi", "admin")).toThrow(/already exists/);
    expect(() => reviewers.create("maha alharbi", "reviewer")).toThrow(/reviewer names/);
    expect(() => reviewers.create("x", "reviewer")).toThrow(/reviewer names/);
    expect(() => reviewers.disable("nobody")).toThrow(/no reviewer named nobody/);
  });
});
