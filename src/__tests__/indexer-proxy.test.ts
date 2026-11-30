import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import type { AddressInfo } from "net";
import type { Server } from "http";

const direct = vi.hoisted(() => ({
  getRetirementById: vi.fn(),
  getRetirementStats: vi.fn(),
  getOrderStats: vi.fn(),
  getRecentOrders: vi.fn(),
}));
vi.mock("../services/indexer.js", () => ({ indexerDirect: direct }));

import { createIndexerProxyRoutes, isValidRetirementId, clampCount, TtlCache } from "../server/indexer-proxy.js";

const HASH = "9EB152DA5BE6013F8F23A7441C6F62C4B439C5C7448B762631A7645C9BE3C7C6";
const NODE = "WyJyZXRpcmVtZW50cyIsMSwyNjgyMjIwNSwwLDBd";

describe("input validation", () => {
  it("accepts node ids and tx hashes only", () => {
    expect(isValidRetirementId(HASH)).toBe(true);
    expect(isValidRetirementId(NODE)).toBe(true);
    expect(isValidRetirementId("1")).toBe(false);
    expect(isValidRetirementId("{ allRetirements { nodes { owner } } }")).toBe(false);
    expect(isValidRetirementId(HASH + "00")).toBe(false);
    expect(isValidRetirementId("Wy\" } evil")).toBe(false);
  });
  it("clamps count to 1..20", () => {
    expect(clampCount("5")).toBe(5);
    expect(clampCount("100000")).toBe(20);
    expect(clampCount("0")).toBe(1);
    expect(clampCount("-3")).toBe(1);
    expect(clampCount("abc")).toBe(10);
    expect(clampCount(undefined)).toBe(10);
  });
});

describe("TtlCache", () => {
  it("caches, de-duplicates in-flight loads, and serves stale on error", async () => {
    const cache = new TtlCache();
    let calls = 0;
    const load = async () => { calls++; await new Promise((r) => setTimeout(r, 10)); return calls; };
    const [a, b] = await Promise.all([cache.get("k", load, () => 1000), cache.get("k", load, () => 1000)]);
    expect([a, b]).toEqual([1, 1]);
    expect(await cache.get("k", load, () => 1000)).toBe(1);
    expect(calls).toBe(1);

    const stale = new TtlCache();
    await stale.get("s", async () => "old", () => 0); // expires immediately
    await new Promise((r) => setTimeout(r, 2));
    expect(await stale.get("s", async () => { throw new Error("down"); }, () => 1000)).toBe("old");
    await expect(new TtlCache().get("x", async () => { throw new Error("down"); }, () => 1)).rejects.toThrow("down");
  });
  it("evicts the oldest entry past the cap", async () => {
    const cache = new TtlCache(2);
    for (const k of ["a", "b", "c"]) await cache.get(k, async () => k, () => 10_000);
    expect(cache.size).toBe(2);
  });
});

describe("proxy routes", () => {
  let server: Server;
  let base: string;

  beforeEach(async () => {
    Object.values(direct).forEach((f) => f.mockReset());
    const app = express();
    app.use(createIndexerProxyRoutes());
    await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/public/indexer`;
  });
  afterEach(async () => { await new Promise((r) => server.close(() => r(null))); });

  it("returns a retirement and caches it", async () => {
    direct.getRetirementById.mockResolvedValue({ nodeId: NODE, txHash: HASH.toLowerCase() });
    const r1 = await (await fetch(`${base}/retirement/${HASH}`)).json();
    const r2 = await (await fetch(`${base}/retirement/${HASH.toLowerCase()}`)).json();
    expect(r1.retirement.nodeId).toBe(NODE);
    expect(r2.retirement.nodeId).toBe(NODE);
    expect(direct.getRetirementById).toHaveBeenCalledTimes(1);
    expect(direct.getRetirementById).toHaveBeenCalledWith(HASH.toLowerCase());
  });

  it("rejects anything that is not an id, without touching the indexer", async () => {
    const res = await fetch(`${base}/retirement/${encodeURIComponent("{__schema{types{name}}}")}`);
    expect(res.status).toBe(400);
    expect(direct.getRetirementById).not.toHaveBeenCalled();
  });

  it("has no generic query endpoint", async () => {
    expect((await fetch(`${base}/graphql`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${base}/anything-else`)).status).toBe(404);
  });

  it("serves stats and clamped recent orders from one upstream call", async () => {
    direct.getRetirementStats.mockResolvedValue({ totalRetirements: 42 });
    direct.getOrderStats.mockResolvedValue({ totalOrders: 7 });
    direct.getRecentOrders.mockResolvedValue(Array.from({ length: 20 }, (_, i) => ({ nodeId: String(i) })));
    expect(await (await fetch(`${base}/retirement-stats`)).json()).toEqual({ totalRetirements: 42 });
    expect(await (await fetch(`${base}/order-stats`)).json()).toEqual({ totalOrders: 7 });
    const three = await (await fetch(`${base}/recent-orders?count=3`)).json();
    const many = await (await fetch(`${base}/recent-orders?count=9999`)).json();
    expect(three.orders).toHaveLength(3);
    expect(many.orders).toHaveLength(20);
    expect(direct.getRecentOrders).toHaveBeenCalledTimes(1);
    expect(direct.getRecentOrders).toHaveBeenCalledWith(20);
  });

  it("returns 502 when the indexer is down and nothing is cached", async () => {
    direct.getRetirementStats.mockRejectedValue(new Error("boom"));
    expect((await fetch(`${base}/retirement-stats`)).status).toBe(502);
  });

  it("rate limits per client", async () => {
    direct.getOrderStats.mockResolvedValue({ totalOrders: 1 });
    const codes: number[] = [];
    for (let i = 0; i < 65; i++) codes.push((await fetch(`${base}/order-stats`)).status);
    expect(codes.filter((c) => c === 200)).toHaveLength(60);
    expect(codes.filter((c) => c === 429)).toHaveLength(5);
  });
});
