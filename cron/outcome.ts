/**
 * Outcome cron — % return at +5/+10/+20 trading days after each golden/death
 * cross, plus the market-index (BTC/SPY/0050) return over the same windows.
 * The raw-vs-benchmark split is what lets signal stats separate "the signal
 * worked" from "the whole market moved".
 *
 * Runs once daily over every cross aged ELIGIBLE_AGE_DAYS to STALE_AGE_DAYS, and
 * recomputes all of it from one fresh download per symbol. Stored values used to
 * be final, so a wrong price stayed wrong: 7 of the 118 stored results on
 * 2026-12-31 rested on a mid-session price (HOOD 04-30, LEU 05-07, PYPL 11-04).
 *
 * The starting price comes from that same download, not from `close_price`. After
 * a stock split Yahoo restates its whole history while `close_price` stays as it
 * was, and dividing one by the other reports a crash that never happened.
 * `close_price` itself is left alone: it is what the alert said.
 *
 * When a symbol cannot be downloaded, the cache may fill empty fields but never
 * replaces a stored one. Past STALE_AGE_DAYS a row keeps what it has.
 *
 * `outcome_computed_at` means "last time this row was written"; its only readers
 * (routes/signals.ts, routes/ai.ts) use it as a has-outcomes `{ not: null }`
 * filter, which is unaffected.
 */

import { db } from "../src/db.js"
import { getAdapter } from "../src/adapters/index.js"
import { bulkInsertOHLCV } from "../src/cache.js"
import { getMarket, marketIndexSymbol } from "../src/utils/strong-death.js"
import type { MarketBucket } from "../src/utils/strong-death.js"
import { dropClosedDays } from "../src/utils/closed-days.js"
import type { OHLCV } from "../src/engine/types.js"
import { addDays, benchmarkBase, windowReturns, closeOnSignalDay, settleOutcome, WINDOW_END_CAL_DAYS,
         ELIGIBLE_AGE_DAYS, STALE_AGE_DAYS } from "../src/utils/outcome-math.js"

// ELIGIBLE_AGE_DAYS / STALE_AGE_DAYS now live in outcome-math.ts, so the
// coverage report in scripts/ae-report.ts reasons about the same numbers this
// cron enforces rather than a second copy of them.

/** Buckets whose index series this cron is responsible for keeping current. */
const BENCHMARK_BUCKETS: MarketBucket[] = ["tw", "us", "crypto"]
/** Deep enough to cover the whole eligibility window plus its +33d horizon. */
const HISTORY_DAYS = STALE_AGE_DAYS + WINDOW_END_CAL_DAYS + 47   // 200

/**
 * Pull current bars for BTCUSDT / SPY / 0050.TW into the cache.
 *
 * WHY THIS RUNS HERE. The benchmark columns read `OhlcvCache` directly and
 * never fetch — and nothing else fetched an index either: index bars only ever
 * arrived as a side effect of `evaluateStrongDeath()`, which runs exclusively
 * on a bar where a DEATH CROSS fires. So an index froze the moment its market
 * stopped producing death crosses. Measured in production on 2026-09-07,
 * SPY's newest cached bar was 2026-07-21 (48 days old) and 0050.TW's was
 * 2026-08-14 (24 days old) — and every one of the 19 crosses missing
 * `benchmark_20d` sits after its own index's last bar: US after 07-21, TW
 * after 08-14, an exact match. That gap was read as "data availability" on
 * 2026-09-02 and it is what failed the Phase 1 A/E report's §1 coverage gate.
 * Left alone, those rows age past STALE_AGE_DAYS and are abandoned unfilled.
 *
 * Three HTTP calls a day. Each index is independent: one dead source must not
 * stop the fill loop, so failures are reported and the pass continues on
 * whatever the cache already holds.
 */
async function refreshBenchmarkIndexes(fresh: Map<string, OHLCV[]>): Promise<string[]> {
  const failed: string[] = []
  await Promise.allSettled(BENCHMARK_BUCKETS.map(async bucket => {
    const { symbol } = marketIndexSymbol(bucket)
    try {
      const { adapter } = getAdapter(symbol)
      const bars = await adapter.fetchOHLCV(symbol, HISTORY_DAYS)
      if (bars.length === 0) {
        failed.push(symbol)
        console.warn(`  ⚠ index ${symbol}: no bars returned`)
        return
      }
      fresh.set(symbol, bars)
      await bulkInsertOHLCV(symbol, adapter.getSource(), bars)
      console.log(`  ↻ index ${symbol}: ${bars.length} bars through ${bars[bars.length - 1].date}`)
    } catch (err) {
      failed.push(symbol)
      console.warn(`  ⚠ index ${symbol} refresh failed:`, (err as Error).message)
    }
  }))
  return failed
}

/** Yahoo times out when every symbol is requested at once. */
const FETCH_CONCURRENCY = 3

/** Download each symbol not already in `fresh`; returns those that could not be. */
async function fetchSymbols(symbols: string[], fresh: Map<string, OHLCV[]>): Promise<string[]> {
  const queue  = [...new Set(symbols)].filter(s => !fresh.has(s))
  const failed: string[] = []
  await Promise.all(Array.from({ length: FETCH_CONCURRENCY }, async () => {
    for (let symbol = queue.shift(); symbol !== undefined; symbol = queue.shift()) {
      try {
        const bars = await getAdapter(symbol).adapter.fetchOHLCV(symbol, HISTORY_DAYS)
        if (bars.length > 0) fresh.set(symbol, bars)
        else failed.push(symbol)
      } catch (err) {
        failed.push(symbol)
        console.warn(`  ⚠ ${symbol}: no fresh prices, using the cache:`, (err as Error).message)
      }
    }
  }))
  return failed
}

export interface OutcomeRunResult {
  /** Rows the eligibility query returned this pass. */
  pending: number
  /** Rows whose recomputation threw. */
  failed: number
  /** Stored values replaced because fresh prices disagreed. */
  corrected: number
  /** Symbols priced from the cache this pass. Not a failure: a delisted one stays here. */
  symbolFetchFailed: string[]
  /** Index symbols that could not be refreshed this pass. */
  indexRefreshFailed: string[]
}

export async function runOutcome(): Promise<OutcomeRunResult> {
  const now = new Date()

  // Indexes first — the benchmark half of the fill loop reads them straight
  // out of the cache and cannot fetch on its own.
  const fresh = new Map<string, OHLCV[]>()
  const indexRefreshFailed = await refreshBenchmarkIndexes(fresh)

  const pending = await db.signalHistory.findMany({
    where: {
      signal: { in: ["golden_cross", "death_cross"] },
      signal_date: { lte: addDays(now, -ELIGIBLE_AGE_DAYS), gte: addDays(now, -STALE_AGE_DAYS) },
    },
    orderBy: { signal_date: "asc" },
  })
  const symbolFetchFailed = await fetchSymbols(pending.map(p => p.symbol), fresh)

  console.log(`Computing outcomes for ${pending.length} signal entries...`)

  let failed = 0
  let corrected = 0

  // Process in parallel batches of 10 to avoid DB connection pool pressure
  const BATCH = 10
  for (let i = 0; i < pending.length; i += BATCH) {
    await Promise.allSettled(pending.slice(i, i + BATCH).map(async entry => {
      try {
        const signalDate = new Date(entry.signal_date)
        const idx        = marketIndexSymbol(getMarket(entry.asset_type, entry.symbol))

        const barsSince = async (symbol: string) => {
          const downloaded = fresh.get(symbol)?.map(b => ({ ...b, date: new Date(b.date) }))
          const rows = downloaded?.filter(b => b.date >= signalDate) ?? await db.ohlcvCache.findMany({
            where: { symbol, date: { gte: signalDate } },
            orderBy: { date: "asc" },
            select: { date: true, open: true, high: true, low: true, close: true, volume: true },
          })
          return dropClosedDays(symbol, rows)
        }
        const [priceRows, idxRows] = await Promise.all([
          barsSince(entry.symbol),
          barsSince(idx.symbol),
        ])

        // No bar for the signal's own day → only the price from the alert is left,
        // which is good enough to fill a gap but not to overrule a stored value.
        const dayClose = closeOnSignalDay(priceRows, signalDate)
        const sym      = windowReturns(priceRows, dayClose ?? entry.close_price, signalDate)
        const idxBase  = benchmarkBase(idxRows, signalDate)
        const bench    = idxBase != null
          ? windowReturns(idxRows, idxBase, signalDate)
          : { d5: null, d10: null, d20: null }

        const symTrusted = fresh.has(entry.symbol) && dayClose !== null
        // The index trades whenever the symbol does, so no bar that day is a hole in
        // the download. benchmarkBase then starts from a later day: fine for an empty
        // field, not for replacing one measured from the right day.
        const idxTrusted = fresh.has(idx.symbol) && closeOnSignalDay(idxRows, signalDate) !== null
        const merged = {
          outcome_5d:    settleOutcome(entry.outcome_5d,    sym.d5,    symTrusted),
          outcome_10d:   settleOutcome(entry.outcome_10d,   sym.d10,   symTrusted),
          outcome_20d:   settleOutcome(entry.outcome_20d,   sym.d20,   symTrusted),
          benchmark_5d:  settleOutcome(entry.benchmark_5d,  bench.d5,  idxTrusted),
          benchmark_10d: settleOutcome(entry.benchmark_10d, bench.d10, idxTrusted),
          benchmark_20d: settleOutcome(entry.benchmark_20d, bench.d20, idxTrusted),
        }
        const changes = (Object.keys(merged) as (keyof typeof merged)[]).filter(k => merged[k] !== entry[k])
        if (changes.length === 0 && entry.outcome_computed_at) return

        // Only if nobody wrote the row since it was read. Both instances can run this
        // job at once, and one that could not download would put back old values.
        const { count } = await db.signalHistory.updateMany({
          where: { id: entry.id, outcome_computed_at: entry.outcome_computed_at },
          data: { ...merged, outcome_computed_at: new Date() },
        })
        if (count === 0) { console.log(`  = ${entry.symbol} ${entry.id}: already written by another run`); return }
        for (const k of changes) {
          if (entry[k] === null) continue
          corrected++
          console.log(`  ✎ ${entry.symbol} ${signalDate.toISOString().slice(0, 10)} ${k}: ${entry[k]!.toFixed(2)} → ${merged[k]!.toFixed(2)}`)
        }

        const fmt = (v: number | null) => v != null ? `${v >= 0 ? "+" : ""}${v.toFixed(1)}%` : "N/A"
        console.log(`  ✓ ${entry.symbol} ${String(entry.signal_date).slice(0, 10)} ${entry.signal}: 5d=${fmt(merged.outcome_5d)} 10d=${fmt(merged.outcome_10d)} 20d=${fmt(merged.outcome_20d)} 大盤20d=${fmt(merged.benchmark_20d)}`)
      } catch (err) {
        failed++
        console.error(`  ✗ ${entry.symbol} ${entry.id}:`, err)
      }
    }))
  }

  console.log(`Outcome computation complete. pending=${pending.length} failed=${failed} corrected=${corrected}` +
              (symbolFetchFailed.length ? ` symbolFetchFailed=${symbolFetchFailed.join(",")}` : "") +
              (indexRefreshFailed.length ? ` indexRefreshFailed=${indexRefreshFailed.join(",")}` : ""))
  return { pending: pending.length, failed, corrected, symbolFetchFailed, indexRefreshFailed }
}
