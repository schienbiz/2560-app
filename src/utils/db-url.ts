// Connection-string tweak for Neon cold starts. No db import, so it is testable alone.
//
// 2026-12-16 00:30Z the Cloudflare cron woke the Render backend and Neon together:
// the backend was up in 6 s, the first query 9 s later failed with
// "PrismaClientInitializationError: Can't reach database server". Neon's docs
// (connect/connection-errors) name the cause: Prisma gave up before the suspended
// compute was active again, which usually takes a few seconds. Render (Oregon) and
// Neon (us-east-1) are not in the same region, so the extra round trips count too.
//
// Two limits, both measured 2026-12-16 against an address that never answers:
//   - connect_timeout (Prisma default 5 s): no params → failed at 5.0 s;
//   - pool_timeout (default 10 s) caps it: connect_timeout=15 alone → failed at
//     10.1 s ("Timed out fetching a new connection from the connection pool");
//     with pool_timeout=20 as well → 15.0 s. So pool_timeout must exceed it.

export const CONNECT_TIMEOUT_S = 15
export const POOL_TIMEOUT_S = 20

/** Appends `name=value` unless `url` already sets `name`. Text only, see below. */
function withParam(url: string, name: string, value: number): string {
  const hash = url.indexOf("#")
  const base = hash === -1 ? url : url.slice(0, hash)
  const fragment = hash === -1 ? "" : url.slice(hash)
  if (new RegExp(`[?&]${name}=`).test(base)) return url
  const sep = !base.includes("?") ? "?" : base.endsWith("?") || base.endsWith("&") ? "" : "&"
  return `${base}${sep}${name}=${value}${fragment}`
}

/**
 * Returns `url` with connect_timeout=15 and pool_timeout=20 added where missing.
 *
 * Appended as text, not rebuilt through URL/URLSearchParams: re-serialising would
 * re-encode every existing value (a space becomes "+"), and a connection string
 * the driver can no longer read takes the whole app down. A value the URL already
 * sets wins; an unset or empty url is returned unchanged.
 */
export function withColdStartTimeouts(url: string | undefined): string | undefined {
  if (!url) return url
  return withParam(withParam(url, "connect_timeout", CONNECT_TIMEOUT_S), "pool_timeout", POOL_TIMEOUT_S)
}
