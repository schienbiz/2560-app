/**
 * A day the Taiwan market never opened must not count as a trading day.
 * The bars below are the real ones Yahoo returned for 2026-10-23, a closure
 * (TWSE's calendar goes 10-22 → 10-27), and for the ordinary days around it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

const cacheRows = vi.fn()
const signalRows = vi.fn()
const signalUpdate = vi.fn()
const indexFetch = vi.fn()
vi.mock("../src/db.js", () => ({
  db: {
    ohlcvCache: {
      findMany: (...a: unknown[]) => cacheRows(...a),
      upsert: () => ({}), createMany: async () => ({ count: 0 }),
    },
    signalHistory: { findMany: (...a: unknown[]) => signalRows(...a), updateMany: async (...a: unknown[]) => (await signalUpdate(...a)) ?? { count: 1 } },
    $transaction: async () => [],
  },
}))
vi.mock("../src/adapters/index.js", () => ({
  getAdapter: (symbol: string) => ({
    adapter: { fetchOHLCV: (...a: unknown[]) => indexFetch(symbol, ...a), getSource: () => "yahoo" },
    normalizedSymbol: symbol,
  }),
}))
vi.mock("../src/utils/symbol.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/utils/symbol.js")>(),
  resolveSymbolForRead: async (symbol: string) => ({ symbol, assetType: "stock" }),
}))

import { findClosedDays, dropClosedDays, isFlatNoTrade } from "../src/utils/closed-days.js"
import { getOrFetchOHLCV, clearOhlcvMemo } from "../src/utils/ohlcv.js"
import { fetchDeepBars, clearDeepMemo } from "../src/utils/strong-death.js"
import { getCachedOHLCVByBarAge } from "../src/cache.js"
import { chartRouter } from "../src/routes/chart.js"
import { runOutcome } from "../cron/outcome.js"

const CLOSED = "2026-10-23"
const flat = (symbol: string, date: string, p: number) => ({ symbol, date: new Date(date), open: p, high: p, low: p, close: p, volume: 0 })
const live = (symbol: string, date: string, p: number) => ({ symbol, date: new Date(date), open: p, high: p + 1, low: p - 1, close: p, volume: 1000 })
const asBar = (r: ReturnType<typeof live>) => ({ ...r, date: r.date.toISOString().slice(0, 10) })

/** 2330.TW daily, `n` days ending 2026-10-24, with the closure in place. */
const series = (n = 80) => Array.from({ length: n }, (_, i) => {
  const d = new Date(Date.UTC(2026, 9, 24) - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10)
  return d === CLOSED ? flat("2330.TW", d, 2385) : live("2330.TW", d, 2385)
})
const closure = [flat("2330.TW", CLOSED, 2385), flat("0050.TW", CLOSED, 106.9), flat("8937.TWO", CLOSED, 23.65)]

/** Answers both queries: the cross-symbol comparison (date.in) and a series read. */
function answer(seriesRows: unknown[], comparison: unknown[] = closure) {
  cacheRows.mockImplementation(async (q: { where: { date?: { in?: Date[] } } }) => q.where.date?.in ? comparison : seriesRows)
}

beforeEach(() => {
  cacheRows.mockReset(); signalRows.mockReset(); signalUpdate.mockReset(); indexFetch.mockReset()
  indexFetch.mockResolvedValue([]); clearOhlcvMemo(); clearDeepMemo()
})

describe("findClosedDays", () => {
  it("every symbol flat with no volume → closed", () => {
    expect([...findClosedDays(closure)]).toEqual([CLOSED])
  })
  it("two flat but another traded → open (2026-04-08: 1314.TW and 8937.TWO had no trades)", () => {
    const d = "2026-04-08"
    expect(findClosedDays([flat("1314.TW", d, 10), flat("8937.TWO", d, 20), live("2330.TW", d, 2000)]).size).toBe(0)
  })
  it("one symbol alone proves nothing, even listed twice", () => {
    expect(findClosedDays([closure[0]]).size).toBe(0)
    expect(findClosedDays([closure[0], closure[0]]).size).toBe(0)
  })
  it("days are judged separately", () => {
    expect([...findClosedDays([...closure, live("2330.TW", "2026-10-22", 2385), flat("8937.TWO", "2026-10-22", 23)])]).toEqual([CLOSED])
  })
})

describe("isFlatNoTrade", () => {
  it("needs both: no volume AND an unchanged price", () => {
    expect(isFlatNoTrade({ open: 5, high: 5, low: 5, close: 5, volume: 0 })).toBe(true)
    expect(isFlatNoTrade({ open: 5, high: 5, low: 5, close: 5, volume: 1 })).toBe(false)
    for (const k of ["open", "high", "low"] as const)
      expect(isFlatNoTrade({ open: 5, high: 5, low: 5, close: 5, volume: 0, [k]: 6 })).toBe(false)
  })
})

describe("dropClosedDays", () => {
  it("removes the closed day and nothing else", async () => {
    answer([])
    const out = await dropClosedDays("2330.TW", series())
    expect(out).toHaveLength(79)
    expect(out.some(b => !b.volume)).toBe(false)
  })
  it("asks only about suspicious days, across TWSE and TPEx", async () => {
    answer([])
    await dropClosedDays("8937.TWO", series())
    const { where } = cacheRows.mock.calls[0][0]
    expect(where.date.in).toEqual([new Date(CLOSED)])
    expect(where.OR).toEqual([{ symbol: { endsWith: ".TW" } }, { symbol: { endsWith: ".TWO" } }])
  })
  it("ordinary bars, and other markets, never touch the database", async () => {
    await dropClosedDays("2330.TW", series().filter(b => b.volume))
    for (const s of ["SPCX", "0700.HK", "BTCUSDT"]) expect(await dropClosedDays(s, series())).toHaveLength(80)
    expect(cacheRows).not.toHaveBeenCalled()
  })
  it("a failed comparison returns the bars instead of killing the scan", async () => {
    cacheRows.mockRejectedValue(new Error("db down"))
    expect(await dropClosedDays("2330.TW", series())).toHaveLength(80)
  })
})

describe("every place that reads prices skips the closed day", () => {
  const raw = () => series().map(asBar)
  const dates = (bars: { date: string }[]) => bars.map(b => b.date)
  const source = { getSource: () => "yahoo", fetchOHLCV: async () => raw() }
  const cached = () => series().map(r => ({ ...r, fetched_at: new Date() }))

  it("scan / backtest / AI: fresh fetch, then the in-process copy", async () => {
    answer([])
    expect(dates(await getOrFetchOHLCV("2330.TW", "stock", 90, source))).not.toContain(CLOSED)
    expect(dates(await getOrFetchOHLCV("2330.TW", "stock", 90, source))).not.toContain(CLOSED)
  })
  it("scan / backtest / AI: database copy", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-24T12:00:00Z") })
    try {
      answer(cached())
      const fetchOHLCV = vi.fn()
      expect(dates(await getOrFetchOHLCV("2330.TW", "stock", 90, { ...source, fetchOHLCV }))).toHaveLength(79)
      expect(fetchOHLCV).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })
  it("morning summary", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-25T00:00:00Z") })
    try { answer(cached()); expect(dates((await getCachedOHLCVByBarAge("2330.TW", "stock", 90))!)).toHaveLength(79) }
    finally { vi.useRealTimers() }
  })
  it("strong-death factors: fresh and cached", async () => {
    answer([]); indexFetch.mockResolvedValue(raw())
    expect(dates(await fetchDeepBars("2330.TW", "stock", "2026-10-24"))).toHaveLength(79)
    clearDeepMemo()
    vi.useFakeTimers({ now: new Date("2026-10-24T12:00:00Z") })
    try {
      indexFetch.mockClear(); answer(series(500).map(r => ({ ...r, fetched_at: new Date() })))
      expect(dates(await fetchDeepBars("2330.TW", "stock", "2026-10-24"))).toHaveLength(499)
      expect(indexFetch).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })
  it("chart page and signal badge", async () => {
    answer([]); indexFetch.mockResolvedValue(raw())
    const chart = await (await chartRouter.request("/chart/2330.TW")).json() as { ohlcv: { date: string }[] }
    expect(chart.ohlcv).toHaveLength(79)
    cacheRows.mockClear()
    await chartRouter.request("/signal/2330.TW")
    expect(cacheRows.mock.calls.some(([q]) => q.where.date?.in)).toBe(true)
  })
  it("outcomes: a horizon landing on the closed day uses the next real session", async () => {
    signalRows.mockResolvedValue([{ id: "s", symbol: "2330.TW", asset_type: "stock", signal: "death_cross", signal_date: new Date("2026-10-16"), close_price: 100,
      outcome_5d: null, outcome_10d: null, outcome_20d: null, benchmark_5d: null, benchmark_10d: null, benchmark_20d: null }])
    answer([live("2330.TW", "2026-10-16", 100), flat("2330.TW", CLOSED, 100), live("2330.TW", "2026-10-27", 92)])
    await runOutcome()
    expect(signalUpdate.mock.calls[0][0].data.outcome_5d).toBeCloseTo(-8)
  })
})
