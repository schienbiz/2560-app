/**
 * Ignore bars for days the Taiwan market never opened.
 *
 * On an unscheduled closure Yahoo returns a bar anyway: open = high = low =
 * close = the previous close, volume 0. Confirmed against TWSE's own calendar
 * for 2026-07-10 and 2026-10-23. One extra bar shifts every MA for the next
 * `slow_period` sessions: 2330.TW was given a golden cross on 2026-09-07 that
 * never happened (three people were told), and 2308.TW's death cross was dated
 * 10-30 instead of 11-02.
 *
 * A flat, zero-volume bar is NOT enough evidence by itself. 8937.TWO simply did
 * not trade on several days in April 2026, 0050.TW was suspended for its split
 * in June 2025, and on 2026-04-08 two symbols were flat while the market was
 * open. So a day counts as closed only when at least MIN_FLAT_SYMBOLS Taiwan
 * symbols are flat and NOT ONE has any volume. With a single Taiwan symbol in
 * the cache there is nothing to compare against, and the bar is kept.
 *
 * Applied when bars are READ. Nothing is deleted, so a source that re-sends the
 * bar cannot bring it back, and a day that later shows volume reappears.
 */

import { db } from "../db.js"

/** Flat symbols needed before "nobody traded" is believed. */
export const MIN_FLAT_SYMBOLS = 2

interface PriceShape { open: number; high: number; low: number; close: number; volume: number }
interface DatedBar extends PriceShape { date: string | Date }

const dayOf = (d: string | Date): string => typeof d === "string" ? d : d.toISOString().slice(0, 10)

/** TWSE and TPEx share one calendar. Other markets have not shown this fault. */
const isTaiwanListed = (symbol: string): boolean => /\.TWO?$/i.test(symbol)

export function isFlatNoTrade(b: PriceShape): boolean {
  return b.volume === 0 && b.open === b.close && b.high === b.close && b.low === b.close
}

/** Days on which several symbols are flat and none traded. Pure. */
export function findClosedDays(rows: (DatedBar & { symbol: string })[]): Set<string> {
  const flat   = new Map<string, Set<string>>()
  const traded = new Set<string>()
  for (const r of rows) {
    const day = dayOf(r.date)
    if (!isFlatNoTrade(r)) { traded.add(day); continue }
    if (!flat.has(day)) flat.set(day, new Set())
    flat.get(day)!.add(r.symbol)
  }
  return new Set([...flat].filter(([day, s]) => s.size >= MIN_FLAT_SYMBOLS && !traded.has(day)).map(([day]) => day))
}

/**
 * `bars` without market-closed days. Queries only when a suspicious bar is
 * present, so an ordinary read costs nothing. If the comparison cannot be made
 * the bars come back unchanged: a scan with one bar too many beats no scan.
 */
export async function dropClosedDays<T extends DatedBar>(symbol: string, bars: T[]): Promise<T[]> {
  if (!isTaiwanListed(symbol)) return bars
  const suspects = bars.filter(isFlatNoTrade).map(b => dayOf(b.date))
  if (suspects.length === 0) return bars

  try {
    const rows = await db.ohlcvCache.findMany({
      where: {
        date: { in: suspects.map(d => new Date(d)) },
        OR: [{ symbol: { endsWith: ".TW" } }, { symbol: { endsWith: ".TWO" } }],
      },
      select: { symbol: true, date: true, open: true, high: true, low: true, close: true, volume: true },
    })
    const closed = findClosedDays(rows)
    return closed.size === 0 ? bars : bars.filter(b => !closed.has(dayOf(b.date)))
  } catch (err) {
    console.warn(`  ⚠ closed-day check failed for ${symbol}:`, (err as Error).message)
    return bars
  }
}
