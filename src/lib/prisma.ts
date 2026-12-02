// Singleton PrismaClient — one connection pool shared across the process.
import { PrismaClient } from "@prisma/client";

declare global {
  // eslint-disable-next-line no-var
  var __prisma: PrismaClient | undefined;
}

// Interactive-transaction limits (ms). Set PRISMA_TX_MAX_WAIT_MS / PRISMA_TX_TIMEOUT_MS to override.
// In development (NODE_ENV unset counts as development, as in config/env.ts) they default to 10 s / 30 s,
// because the shared dev database is remote and slow; elsewhere Prisma's own defaults (2 s / 5 s) apply
// unless configured.
const isDevelopment = (process.env.NODE_ENV ?? "development") === "development";
function txLimit(name: string, devDefault: number): number | undefined {
  const raw = process.env[name]?.trim();
  if (raw) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive whole number of milliseconds (got "${raw}").`);
    return n;
  }
  return isDevelopment ? devDefault : undefined;
}
const txMaxWait = txLimit("PRISMA_TX_MAX_WAIT_MS", 10_000);
const txTimeout = txLimit("PRISMA_TX_TIMEOUT_MS", 30_000);

// A screen fires 6–12 queries at once. Prisma's default pool is (CPU cores × 2 + 1), which is tiny on small hosting,
// so those queries queue one behind another. Use 10 connections unless DATABASE_URL already sets connection_limit.
function pooledUrl(): string | undefined {
  const url = process.env.DATABASE_URL;
  if (!url || /[?&]connection_limit=/.test(url)) return undefined;
  return url + (url.includes("?") ? "&" : "?") + "connection_limit=10";
}

export const prisma =
  global.__prisma ??
  new PrismaClient({
    datasourceUrl: pooledUrl(),
    log: process.env.NODE_ENV === "development" ? ["query", "warn", "error"] : ["warn", "error"],
    ...(txMaxWait !== undefined || txTimeout !== undefined
      ? { transactionOptions: { ...(txMaxWait !== undefined ? { maxWait: txMaxWait } : {}), ...(txTimeout !== undefined ? { timeout: txTimeout } : {}) } }
      : {}),
  });

if (process.env.NODE_ENV !== "production") {
  global.__prisma = prisma;
}
