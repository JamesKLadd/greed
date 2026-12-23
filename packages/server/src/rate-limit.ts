/**
 * In-memory rate limiting for the auth endpoints.
 *
 * Signup, login and password-reset were unthrottled, so they could be
 * brute-forced or spam-registered against. A fixed-window counter per
 * (bucket, client) is enough here: the server is a single process, and the goal
 * is to blunt automated abuse rather than to coordinate limits across a fleet.
 * If this ever runs multiple instances, move the counters to the database.
 */

interface Window {
  count: number;
  /** Epoch ms when the current window expires. */
  resetAt: number;
}

const windows = new Map<string, Window>();

/** Drop expired entries so the map can't grow without bound. */
function sweep(now: number): void {
  if (windows.size < 500) return;
  for (const [key, w] of windows) if (w.resetAt <= now) windows.delete(key);
}

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the caller may retry (only meaningful when blocked). */
  retryAfter: number;
}

/**
 * Count one hit against `bucket` for `client`, allowing `limit` per `windowMs`.
 */
export function rateLimit(
  bucket: string,
  client: string,
  limit: number,
  windowMs: number,
): RateLimitResult {
  const now = Date.now();
  sweep(now);
  const key = `${bucket}:${client}`;
  const existing = windows.get(key);

  if (!existing || existing.resetAt <= now) {
    windows.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfter: 0 };
  }

  existing.count += 1;
  if (existing.count > limit) {
    return { allowed: false, retryAfter: Math.ceil((existing.resetAt - now) / 1000) };
  }
  return { allowed: true, retryAfter: 0 };
}

/** Clear all counters (tests). */
export function resetRateLimits(): void {
  windows.clear();
}

/** Wrong passwords one ACCOUNT takes, from anywhere, before it stops listening. */
const FAILED_LOGINS = 20;
const FAILED_LOGIN_MS = 15 * 60_000;

/**
 * May anyone try this account's password right now?
 *
 * The per-address limit stops one machine guessing; this stops many, or one
 * that keeps changing its address. Only failures count, so the owner signing in
 * on several devices never meets it, and people already signed in stay signed
 * in: all it can cost them, if somebody is hammering their name, is waiting to
 * sign in somewhere new.
 */
export function loginAllowed(account: string): boolean {
  const w = windows.get(`failed:${account}`);
  return !w || w.resetAt <= Date.now() || w.count < FAILED_LOGINS;
}

export function loginFailed(account: string): void {
  rateLimit("failed", account, FAILED_LOGINS, FAILED_LOGIN_MS);
}

export function loginSucceeded(account: string): void {
  windows.delete(`failed:${account}`);
}

/**
 * Who is asking, for counting against.
 *
 * Render sits behind Cloudflare, which sets `cf-connecting-ip` itself and
 * refuses a request that arrives already carrying one, so that is the address
 * to believe. x-forwarded-for is not: Render ADDS to whatever the caller sent,
 * so its first entry is anything the caller likes. Taken on trust, a made-up
 * address per request walked straight past the login limit (checked against the
 * live server). It is only the fallback, for a host with no Cloudflare.
 */
export function clientKey(
  headers: Record<string, string | string[] | undefined>,
  socketIp = "",
): string {
  const cf = headers["cf-connecting-ip"];
  if (typeof cf === "string" && cf.trim()) return cf.trim();
  const fwd = headers["x-forwarded-for"];
  const raw = Array.isArray(fwd) ? fwd[0] : fwd;
  const first = raw?.split(",")[0]?.trim();
  return first || socketIp || "unknown";
}
