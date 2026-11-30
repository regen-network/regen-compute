import { describe, it, expect } from "vitest";
import { getDb, beginIdempotentRequest, finishIdempotentRequest, releaseIdempotentRequest, claimProfileSyncSession } from "../server/db.js";

describe("idempotency records", () => {
  const db = getDb(":memory:");

  it("gives exactly one caller 'new', then reports in-progress, then replays", () => {
    expect(beginIdempotentRequest(db, 1, "key-00000001", "h1")).toEqual({ state: "new" });
    expect(beginIdempotentRequest(db, 1, "key-00000001", "h1")).toEqual({ state: "in_progress" });
    finishIdempotentRequest(db, 1, "key-00000001", 200, { status: "success", tx_hash: "abc" });
    expect(beginIdempotentRequest(db, 1, "key-00000001", "h1")).toEqual({
      state: "replay", httpStatus: 200, body: { status: "success", tx_hash: "abc" },
    });
  });

  it("flags the same key with a different body, and scopes keys per user", () => {
    expect(beginIdempotentRequest(db, 1, "key-00000001", "other")).toEqual({ state: "mismatch" });
    expect(beginIdempotentRequest(db, 2, "key-00000001", "h1")).toEqual({ state: "new" });
  });

  it("release frees an unfinished key but never a finished one", () => {
    expect(beginIdempotentRequest(db, 3, "key-00000003", "h")).toEqual({ state: "new" });
    releaseIdempotentRequest(db, 3, "key-00000003");
    expect(beginIdempotentRequest(db, 3, "key-00000003", "h")).toEqual({ state: "new" });
    finishIdempotentRequest(db, 3, "key-00000003", 202, { status: "pending" });
    releaseIdempotentRequest(db, 3, "key-00000003");
    expect(beginIdempotentRequest(db, 3, "key-00000003", "h").state).toBe("replay");
  });

  it("allows one profile sync per checkout session", () => {
    expect(claimProfileSyncSession(db, "cs_test_1", 1)).toBe(true);
    expect(claimProfileSyncSession(db, "cs_test_1", 1)).toBe(false);
    expect(claimProfileSyncSession(db, "cs_test_2", 1)).toBe(true);
  });
});
