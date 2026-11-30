/**
 * Public, read-only indexer lookups for the regen-compute MCP package.
 *
 * api.regen.network sits behind bot protection, so the package (running on end
 * users' machines) can no longer query the indexer GraphQL endpoint directly.
 * This router exposes ONLY the four fixed lookups the package needs. It is not
 * a GraphQL pass-through: callers cannot supply a query, only a validated id or
 * a clamped count, so it cannot be used to run arbitrary (slow) indexer queries.
 *
 * Every response is cached in memory and each client IP is rate limited, so the
 * load this puts on the indexer is bounded regardless of how it is called.
 */

import { Router, type Request, type Response } from "express";
import { indexerDirect } from "../services/indexer.js";

const PREFIX = "/api/public/indexer";

/** Requests per client IP per minute across all proxy endpoints. */
const RATE_LIMIT_PER_MINUTE = 60;
/** Upper bound on cached entries (certificate lookups are keyed by id). */
const MAX_CACHE_ENTRIES = 2000;
/** Recent orders: always fetch this many upstream, slice per request. */
const RECENT_ORDERS_FETCH = 20;

const TTL = {
  retirementFound: 60 * 60_000, // retirements are immutable once indexed
  retirementMissing: 5_000, // short, so a just-broadcast tx shows up quickly
  stats: 5 * 60_000,
  recentOrders: 60_000,
};

/** Retirement node ids are base64 of ["retirements",...]; tx hashes are 64 hex chars. */
const NODE_ID_RE = /^Wy[A-Za-z0-9+/_-]{6,198}={0,2}$/;
const TX_HASH_RE = /^[0-9a-fA-F]{64}$/;

export function isValidRetirementId(id: string): boolean {
  return NODE_ID_RE.test(id) || TX_HASH_RE.test(id);
}

export function clampCount(raw: unknown, fallback = 10): number {
  const n = typeof raw === "string" ? parseInt(raw, 10) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, 1), RECENT_ORDERS_FETCH);
}

interface CacheEntry {
  value: unknown;
  expires: number;
}

/** Small TTL cache with in-flight de-duplication and stale-on-error. Exported for tests. */
export class TtlCache {
  private entries = new Map<string, CacheEntry>();
  private inFlight = new Map<string, Promise<unknown>>();

  constructor(private maxEntries: number = MAX_CACHE_ENTRIES) {}

  async get<T>(key: string, load: () => Promise<T>, ttlFor: (value: T) => number): Promise<T> {
    const now = Date.now();
    const hit = this.entries.get(key);
    if (hit && hit.expires > now) return hit.value as T;

    const pending = this.inFlight.get(key);
    if (pending) return pending as Promise<T>;

    const p = (async () => {
      try {
        const value = await load();
        this.set(key, value, ttlFor(value));
        return value;
      } catch (err) {
        // Indexer unavailable: serve the last known value rather than fail.
        if (hit) return hit.value as T;
        throw err;
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, p);
    return p;
  }

  private set(key: string, value: unknown, ttlMs: number): void {
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      // Map iterates in insertion order: drop the oldest entry.
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.delete(key);
    this.entries.set(key, { value, expires: Date.now() + ttlMs });
  }

  get size(): number {
    return this.entries.size;
  }
}

function rateLimiter(maxPerMinute: number) {
  const windows = new Map<string, { count: number; windowStart: number }>();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [k, w] of windows) if (now - w.windowStart > 120_000) windows.delete(k);
  }, 300_000);
  if (typeof cleanup.unref === "function") cleanup.unref();

  return (req: Request, res: Response, next: () => void): void => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const w = windows.get(ip);
    if (!w || now - w.windowStart >= 60_000) {
      windows.set(ip, { count: 1, windowStart: now });
      next();
      return;
    }
    if (w.count >= maxPerMinute) {
      const retryAfter = Math.max(1, Math.ceil((w.windowStart + 60_000 - now) / 1000));
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({ error: "Too many requests. Please try again in a minute." });
      return;
    }
    w.count++;
    next();
  };
}

export function createIndexerProxyRoutes(): Router {
  const router = Router();
  const cache = new TtlCache();

  router.use(PREFIX, rateLimiter(RATE_LIMIT_PER_MINUTE));

  const unavailable = (res: Response, err: unknown): void => {
    console.warn("Indexer proxy upstream error:", err instanceof Error ? err.message : err);
    res.status(502).json({ error: "Indexer temporarily unavailable" });
  };

  // Retirement certificate by node id or transaction hash.
  router.get(`${PREFIX}/retirement/:id`, async (req: Request, res: Response) => {
    const raw = String(req.params.id ?? "");
    if (!isValidRetirementId(raw)) {
      res.status(400).json({ error: "id must be a retirement node id or a 64-character transaction hash" });
      return;
    }
    const id = TX_HASH_RE.test(raw) ? raw.toLowerCase() : raw;
    try {
      const retirement = await cache.get(
        `retirement:${id}`,
        () => indexerDirect.getRetirementById(id),
        (value) => (value ? TTL.retirementFound : TTL.retirementMissing)
      );
      res.setHeader("Cache-Control", retirement ? "public, max-age=3600" : "no-store");
      res.json({ retirement });
    } catch (err) {
      unavailable(res, err);
    }
  });

  router.get(`${PREFIX}/retirement-stats`, async (_req: Request, res: Response) => {
    try {
      const stats = await cache.get("retirement-stats", () => indexerDirect.getRetirementStats(), () => TTL.stats);
      res.setHeader("Cache-Control", "public, max-age=300");
      res.json(stats);
    } catch (err) {
      unavailable(res, err);
    }
  });

  router.get(`${PREFIX}/order-stats`, async (_req: Request, res: Response) => {
    try {
      const stats = await cache.get("order-stats", () => indexerDirect.getOrderStats(), () => TTL.stats);
      res.setHeader("Cache-Control", "public, max-age=300");
      res.json(stats);
    } catch (err) {
      unavailable(res, err);
    }
  });

  router.get(`${PREFIX}/recent-orders`, async (req: Request, res: Response) => {
    const count = clampCount(req.query.count);
    try {
      const orders = await cache.get(
        "recent-orders",
        () => indexerDirect.getRecentOrders(RECENT_ORDERS_FETCH),
        () => TTL.recentOrders
      );
      res.setHeader("Cache-Control", "public, max-age=60");
      res.json({ orders: orders.slice(0, count) });
    } catch (err) {
      unavailable(res, err);
    }
  });

  // Anything else under the prefix is not a supported lookup.
  router.use(PREFIX, (_req: Request, res: Response) => {
    res.status(404).json({ error: "Unknown indexer lookup" });
  });

  return router;
}
