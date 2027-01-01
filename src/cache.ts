/**
 * OHLCV cache layer.
 *
 * Freshness (see isCacheStale for the reasoning behind each number):
 *   Stock, bar dated today:                 30 minutes
 *   Stock, newest bar from a past day:      until the next SETTLE_TIMES_UTC
 *   Crypto:                                 15 minutes
 *
 * Those answer "must I refetch before trusting this for a SIGNAL?". Reporting
 * surfaces that deliberately never fetch ask a different question and use
 * getCachedOHLCVByBarAge / isBarTooOld instead.
 */

import { db } from "./db.js"
import { dropClosedDays } from "./utils/closed-days.js"
import type { OHLCV, AssetType } from "./engine/types.js"

/**
 * When each market's close is certain to be available: the bell plus the 30
 * minutes yahoo.ts allows. In UTC, before the scan that needs it:
 *   06:00  Taiwan (13:30 local)              scan-tw 06:07
 *   20:30  US, summer time                   scan-us 22:07
 *   21:30  US, winter time                   scan-us 22:07
 *   08:30  Hong Kong (no scan; charts only)
 *
 * And once more two minutes before each scan: if the source was late with the day,
 * a chart opened after the close cached a series ending yesterday, and the scan
 * must ask again rather than be served it.
 *   06:05  before scan-tw        22:05  before scan-us
 */
export const SETTLE_TIMES_UTC: ReadonlyArray<readonly [number, number]> = [
  [6, 0], [6, 5], [8, 30], [20, 30], [21, 30], [22, 5],
]

/**
 * Is the cached series stale?
 *
 * `latestBarDate` is the date of the newest cached bar; `fetchedAt` is when it
 * was written. Pure (inject `now` for tests).
 *
 * Stocks: the adapter only returns finished sessions (see isUnfinishedBar), so a
 * series whose newest bar is from a past day is complete until some market's next
 * close is in. That moment has to end its life: a chart opened mid-session caches
 * yesterday's series, and the scan after the bell must not be served it, or it
 * would miss the day it is there to look at.
 *
 * A today-dated bar is already a close; 30 minutes lets a late correction from
 * Yahoo through.
 */
export function isCacheStale(
  latestBarDate: Date,
  fetchedAt: Date,
  assetType: AssetType,
  now: number = Date.now()
): boolean {
  if (assetType === "crypto") {
    return now - fetchedAt.getTime() > 15 * 60 * 1000   // 15 min
  }
  const todayUTC = new Date(now).toISOString().slice(0, 10)
  if (latestBarDate.toISOString().slice(0, 10) === todayUTC) {
    return now - fetchedAt.getTime() > 30 * 60 * 1000
  }
  return SETTLE_TIMES_UTC.some(([h, m]) => {
    const next = new Date(fetchedAt)
    next.setUTCHours(h, m, 0, 0)
    if (next.getTime() <= fetchedAt.getTime()) next.setUTCDate(next.getUTCDate() + 1)
    return now >= next.getTime()
  })
}

interface CachedRow {
  date: Date; open: number; high: number; low: number; close: number; volume: number
  fetched_at: Date
}

async function readCachedRows(symbol: string, days: number): Promise<CachedRow[] | null> {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  const rows = await db.ohlcvCache.findMany({
    where: { symbol, date: { gte: cutoff } },
    orderBy: { date: "asc" },
  })
  if (rows.length === 0) return null
  if (rows.length < Math.min(days, 60)) return null   // not enough history
  return rows
}

function toBars(rows: CachedRow[], days: number): OHLCV[] {
  return rows.slice(-days).map(r => ({
    date:   r.date.toISOString().slice(0, 10),
    open:   r.open,
    high:   r.high,
    low:    r.low,
    close:  r.close,
    volume: r.volume,
  }))
}

export async function getCachedOHLCV(
  symbol: string,
  assetType: AssetType,
  days: number
): Promise<OHLCV[] | null> {
  const rows = await readCachedRows(symbol, days)
  if (!rows) return null
  const latest = rows[rows.length - 1]
  if (isCacheStale(latest.date, latest.fetched_at, assetType)) return null
  return toBars(rows, days)
}

/**
 * How old the newest BAR may be before a digest should stop reporting on it.
 * Seven days clears a Friday close read on the following Monday plus a public
 * holiday, without letting a genuinely abandoned series be narrated as news.
 */
export const DIGEST_MAX_BAR_AGE_DAYS = 7

/** Is the newest bar older than `maxAgeDays`? Pure (inject `now` for tests). */
export function isBarTooOld(latestBarDate: Date, maxAgeDays: number, now: number = Date.now()): boolean {
  return now - latestBarDate.getTime() > maxAgeDays * 24 * 60 * 60 * 1000
}

/**
 * Read-only cache read for REPORTING surfaces, judged on the newest bar's date
 * rather than on when the row was written.
 *
 * `isCacheStale` answers "must I refetch before trusting this for a signal?" —
 * the right question for the scan, the wrong one for a digest that deliberately
 * never fetches. Crypto's rule there is a flat 15-minute TTL, and the morning
 * summary runs at 00:00 UTC while the crypto scan writes at 01:00 UTC, so the
 * newest crypto write was ALWAYS ~23 hours old and always judged stale:
 * `getCachedOHLCV` returned null, every crypto symbol was skipped, and a user
 * holding BTCUSDT/ETHUSDT (four such watchlist rows in production) was told
 * 「今天自選股全部平靜」 on a day their coin had crossed.
 *
 * What a digest actually needs to know is whether the DATA is recent enough to
 * describe, which this answers — and the caller still prints 「資料至 {date}」
 * so the reader sees exactly which close the advice is based on.
 */
/**
 * Why getCachedOHLCVByBarAge said null: a short but live series (a new listing
 * — the scan's insufficient-data case) versus no recent bars at all, which is a
 * data fault a digest must not narrate as a quiet market.
 */
export async function whyNoCachedSeries(
  symbol: string,
  maxBarAgeDays: number = DIGEST_MAX_BAR_AGE_DAYS
): Promise<"thin-history" | "stale-or-missing"> {
  const newest = await db.ohlcvCache.findFirst({ where: { symbol }, orderBy: { date: "desc" }, select: { date: true } })
  return newest && !isBarTooOld(newest.date, maxBarAgeDays) ? "thin-history" : "stale-or-missing"
}

export async function getCachedOHLCVByBarAge(
  symbol: string,
  assetType: AssetType,
  days: number,
  maxBarAgeDays: number = DIGEST_MAX_BAR_AGE_DAYS
): Promise<OHLCV[] | null> {
  const rows = await readCachedRows(symbol, days)
  if (!rows) return null
  if (isBarTooOld(rows[rows.length - 1].date, maxBarAgeDays)) return null
  return dropClosedDays(symbol, toBars(rows, days))
}

/**
 * Drop any bar dated today (or later) — settled days only.
 *
 * `bulkInsertOHLCV`'s whole premise is that historical bars are immutable, so
 * insert-or-skip is safe. A bar dated TODAY is not historical: Yahoo's chart
 * API hands back the session's still-forming candle, and skipDuplicates then
 * makes that snapshot PERMANENT — a later fetch of the settled close is
 * skipped, not applied.
 *
 * Measured in production on 2026-09-08. The daily outcome cron is scheduled for
 * 10:00 UTC but GitHub ran it at 14:12 UTC (its last three starts were 13:26,
 * 15:33 and 14:12 — routinely after the 13:30 US open), so the benchmark-index
 * refresh introduced in v1.7.0 stored SPY's mid-session price of 766.395 as the
 * 2026-09-08 close. The real close was 765.960, and the row could never
 * self-correct. 0050.TW was worse: fetched at 04:47 UTC while the Taiwan
 * session was still open, it stored a provisional bar the source itself no
 * longer reports at all.
 *
 * `upsertOHLCV` deliberately does NOT do this: the scan needs today's settled
 * bar in the cache (it is the bar `detectCross` fires on), and that path
 * updates on conflict, so an intraday write there is corrected by the next
 * read — `isCacheStale` gives a today-dated stock bar a 30-minute TTL exactly
 * so that happens.
 *
 * `>= today` rather than `=== today` also discards future-dated garbage.
 */
export function settledBarsOnly(bars: OHLCV[], now: number = Date.now()): OHLCV[] {
  const todayUTC = new Date(now).toISOString().slice(0, 10)
  return bars.filter(b => b.date < todayUTC)
}

/**
 * Bulk-insert SETTLED bars in a single statement, skipping rows that exist.
 *
 * For deep-history backfill (strong-death's ~500-bar series) the upsert chain
 * below is pathological: ~500 sequential round trips ≈ minutes at WAN latency
 * and tens of seconds cross-region, measured 75× slower than one createMany.
 * Insert-or-skip is correct for settled bars — see settledBarsOnly for why
 * today's bar has to be excluded, and why the shallow scan path (upsertOHLCV)
 * must not do the same.
 *
 * Callers are unaffected in what they SEE: both read the adapter's return value
 * for their own maths and treat the cache purely as a write-behind, so a
 * missing today-bar costs at most one extra fetch on the next run.
 */
export async function bulkInsertOHLCV(
  symbol: string,
  source: string,
  bars: OHLCV[]
): Promise<void> {
  const settled = settledBarsOnly(bars)
  if (settled.length === 0) return
  await db.ohlcvCache.createMany({
    data: settled.map(b => ({
      symbol, source, date: new Date(b.date),
      open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
    })),
    skipDuplicates: true,
  })
}

const UPSERT_BATCH = 20

export async function upsertOHLCV(
  symbol: string,
  source: string,
  bars: OHLCV[]
): Promise<void> {
  // Batch into groups of UPSERT_BATCH to avoid saturating the DB connection pool
  // (90 parallel upserts would open 90 connections; sequential batches are safer)
  for (let i = 0; i < bars.length; i += UPSERT_BATCH) {
    await db.$transaction(
      bars.slice(i, i + UPSERT_BATCH).map(b =>
        db.ohlcvCache.upsert({
          where:  { symbol_date: { symbol, date: new Date(b.date) } },
          create: { symbol, source, date: new Date(b.date), open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume },
          update: { open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, fetched_at: new Date() },
        })
      )
    )
  }
}
