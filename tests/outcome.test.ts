import { describe, it, expect, vi, beforeEach } from "vitest"

// Mock the data layer before importing the module under test.
const findManySignals = vi.fn()
const updateSignal = vi.fn()
const findManyOhlcv = vi.fn()
const indexFetch    = vi.fn()
const bulkInsert    = vi.fn()

vi.mock("../src/db.js", () => ({
  db: {
    signalHistory: {
      findMany: (...args: unknown[]) => findManySignals(...args),
      updateMany: async (...args: unknown[]) => (await updateSignal(...args)) ?? { count: 1 },
    },
    ohlcvCache: {
      findMany: (...args: unknown[]) => findManyOhlcv(...args),
    },
  },
}))

// runOutcome now refreshes the benchmark index series before the fill loop.
// Without these mocks the suite would make real Yahoo/Kraken calls — a unit
// test that silently depends on the network being up and the market reachable.
vi.mock("../src/adapters/index.js", () => ({
  getAdapter: (symbol: string) => ({
    adapter: {
      fetchOHLCV: (...args: unknown[]) => indexFetch(symbol, ...args),
      getSource:  () => "yahoo",
    },
    normalizedSymbol: symbol,
  }),
}))
vi.mock("../src/cache.js", () => ({
  bulkInsertOHLCV: (...args: unknown[]) => bulkInsert(...args),
}))

import {
  addDays, firstCloseOnOrAfter, windowReturns, benchmarkBase, settleOutcome,
  MAX_TARGET_LAG_DAYS,
  WINDOW_CAL_DAYS, BENCHMARK_BASE_MAX_LAG_DAYS,
} from "../src/utils/outcome-math.js"
import type { PriceBar } from "../src/utils/outcome-math.js"
import { runOutcome } from "../cron/outcome.js"

const SIGNAL = new Date("2026-06-01T00:00:00.000Z")

/** Daily bars from `signalDate` for `n` calendar days, close = 100 + day offset. */
function dailyBars(n: number, from = SIGNAL, base = 100): PriceBar[] {
  return Array.from({ length: n }, (_, i) => ({ date: addDays(from, i), close: base + i }))
}

// ─── windowReturns ───────────────────────────────────────────────────────────

describe("windowReturns", () => {
  it("takes the first close on/after each +7/+14/+28 calendar-day target", () => {
    const rows = dailyBars(34) // close at +7d = 107, +14d = 114, +28d = 128
    const r = windowReturns(rows, 100, SIGNAL)
    expect(r.d5).toBeCloseTo(7)
    expect(r.d10).toBeCloseTo(14)
    expect(r.d20).toBeCloseTo(28)
  })

  it("skips a weekend hole to the next available bar", () => {
    // no bar exactly at +7d: next bar is +9d (close 109)
    const rows = dailyBars(34).filter(b => b.date.getTime() !== addDays(SIGNAL, 7).getTime()
      && b.date.getTime() !== addDays(SIGNAL, 8).getTime())
    expect(windowReturns(rows, 100, SIGNAL).d5).toBeCloseTo(9)
  })

  it("returns null for windows beyond the available data instead of guessing", () => {
    const rows = dailyBars(10) // covers +7d only
    const r = windowReturns(rows, 100, SIGNAL)
    expect(r.d5).toBeCloseTo(7)
    expect(r.d10).toBeNull()
    expect(r.d20).toBeNull()
  })
})

// ─── benchmarkBase ───────────────────────────────────────────────────────────

describe("benchmarkBase", () => {
  it("uses the first bar on/after the signal date", () => {
    expect(benchmarkBase(dailyBars(5), SIGNAL)).toBe(100)
  })

  it("tolerates a short holiday lag but rejects a cache gap", () => {
    const holiday = dailyBars(5, addDays(SIGNAL, BENCHMARK_BASE_MAX_LAG_DAYS))
    expect(benchmarkBase(holiday, SIGNAL)).toBe(100)
    const gap = dailyBars(5, addDays(SIGNAL, BENCHMARK_BASE_MAX_LAG_DAYS + 1))
    expect(benchmarkBase(gap, SIGNAL)).toBeNull()
    expect(benchmarkBase([], SIGNAL)).toBeNull()
  })
})

// ─── runOutcome ──────────────────────────────────────────────────────────────

describe("runOutcome", () => {
  beforeEach(() => {
    findManySignals.mockReset()
    updateSignal.mockReset()
    findManyOhlcv.mockReset()
    indexFetch.mockReset()
    bulkInsert.mockReset()
    updateSignal.mockResolvedValue(undefined)
    // Everything comes from the cache unless a test says otherwise.
    indexFetch.mockImplementation(async () => { throw new Error("download unavailable") })
    bulkInsert.mockResolvedValue(undefined)
  })

  /**
   * Prices the download returns. Until a test calls this, every per-symbol
   * download fails and the run works from the cache (findManyOhlcv).
   */
  const INDEXES = ["SPY", "0050.TW", "BTCUSDT"]
  const asBars = (rows: PriceBar[]) => rows.map(r => ({
    date: r.date.toISOString().slice(0, 10), open: r.close, high: r.close, low: r.close, close: r.close, volume: 1 }))
  const download = (bySymbol: Record<string, PriceBar[]>) =>
    indexFetch.mockImplementation(async (symbol: string) => {
      if (!bySymbol[symbol]) throw new Error(`no download for ${symbol}`)
      return asBars(bySymbol[symbol])
    })

  const entry = {
    id: "sig1",
    symbol: "PYPL",
    asset_type: "stock",
    signal: "death_cross",
    signal_date: SIGNAL,
    close_price: 100,
    outcome_5d: null, outcome_10d: null, outcome_20d: null,
    benchmark_5d: null, benchmark_10d: null, benchmark_20d: null,
  }

  it("selects every cross inside the age window, finished or not, with no row limit", async () => {
    findManySignals.mockResolvedValue([])
    await runOutcome()
    const where = findManySignals.mock.calls[0][0].where
    expect(where.OR).toBeUndefined()
    expect(findManySignals.mock.calls[0][0].take).toBeUndefined()   // oldest-first + a cap would starve new rows
    expect(where.signal_date.lte).toBeInstanceOf(Date)
    expect(where.signal_date.gte).toBeInstanceOf(Date)
    // eligibility ordering: stale cutoff (gte) is older than maturity cutoff (lte)
    expect(where.signal_date.gte.getTime()).toBeLessThan(where.signal_date.lte.getTime())
  })

  it("fills outcomes and SPY benchmark for a US stock, and stamps outcome_computed_at", async () => {
    findManySignals.mockResolvedValue([entry])
    findManyOhlcv.mockImplementation(({ where }: { where: { symbol: string } }) =>
      Promise.resolve(where.symbol === "PYPL" ? dailyBars(34, SIGNAL, 100) : dailyBars(34, SIGNAL, 200)))
    await runOutcome()

    // benchmark routed to SPY (us bucket), not the symbol itself
    const queried = findManyOhlcv.mock.calls.map(c => c[0].where.symbol).sort()
    expect(queried).toEqual(["PYPL", "SPY"])

    const data = updateSignal.mock.calls[0][0].data
    expect(data.outcome_5d).toBeCloseTo(7)                            // (107-100)/100
    expect(data.outcome_20d).toBeCloseTo(28)
    expect(data.benchmark_5d).toBeCloseTo((207 - 200) / 200 * 100)    // index base 200
    expect(data.benchmark_20d).toBeCloseTo((228 - 200) / 200 * 100)
    expect(data.outcome_computed_at).toBeInstanceOf(Date)
  })

  it("from the cache alone it fills gaps but never overwrites", async () => {
    // first pass stored outcome_5d = -7.73; later bars now allow 10d/20d
    findManySignals.mockResolvedValue([{ ...entry, outcome_5d: -7.73 }])
    findManyOhlcv.mockImplementation(({ where }: { where: { symbol: string } }) =>
      Promise.resolve(where.symbol === "PYPL" ? dailyBars(34) : dailyBars(34, SIGNAL, 200)))
    await runOutcome()

    const data = updateSignal.mock.calls[0][0].data
    expect(data.outcome_5d).toBe(-7.73)       // preserved, not recomputed to +7
    expect(data.outcome_10d).toBeCloseTo(14)  // gap filled
    expect(data.outcome_20d).toBeCloseTo(28)
  })

  it("leaves benchmarks null (not fabricated) when the index cache has a gap at the base", async () => {
    findManySignals.mockResolvedValue([entry])
    findManyOhlcv.mockImplementation(({ where }: { where: { symbol: string } }) =>
      Promise.resolve(where.symbol === "PYPL"
        ? dailyBars(34)
        : dailyBars(10, addDays(SIGNAL, BENCHMARK_BASE_MAX_LAG_DAYS + 3), 200)))
    await runOutcome()

    const data = updateSignal.mock.calls[0][0].data
    expect(data.outcome_5d).toBeCloseTo(7)
    expect(data.benchmark_5d).toBeNull()
    expect(data.benchmark_20d).toBeNull()
  })

  it("routes TW symbols to 0050.TW and crypto to BTCUSDT", async () => {
    findManySignals.mockResolvedValue([
      { ...entry, id: "s2", symbol: "2308.TW", asset_type: "stock" },
      { ...entry, id: "s3", symbol: "ETHUSDT", asset_type: "crypto" },
    ])
    findManyOhlcv.mockResolvedValue([])
    await runOutcome()
    const queried = findManyOhlcv.mock.calls.map(c => c[0].where.symbol)
    expect(queried).toContain("0050.TW")
    expect(queried).toContain("BTCUSDT")
  })

  it("one failing row does not block the rest of the batch", async () => {
    findManySignals.mockResolvedValue([
      { ...entry, id: "bad" },
      { ...entry, id: "good", symbol: "HOOD" },
    ])
    findManyOhlcv.mockImplementation(({ where }: { where: { symbol: string } }) => {
      if (where.symbol === "PYPL") return Promise.reject(new Error("boom"))
      return Promise.resolve(dailyBars(34))
    })
    await runOutcome()
    const updatedIds = updateSignal.mock.calls.map(c => c[0].where.id)
    expect(updatedIds).toEqual(["good"])
  })

  // ── Benchmark index maintenance ───────────────────────────────────────────
  // Regression for the production state found on 2026-09-07: SPY's newest
  // cached bar was 48 days old and 0050.TW's 24 days old, because index bars
  // only ever arrived as a side effect of a death cross firing. Every cross
  // that fell after its index's last bar had benchmark_20d = null forever.

  it("refreshes all three benchmark indexes before filling, and writes them to the cache", async () => {
    findManySignals.mockResolvedValue([])
    download(Object.fromEntries(INDEXES.map(s => [s, dailyBars(34)])))
    await runOutcome()

    const fetched = indexFetch.mock.calls.map(c => c[0]).sort()
    expect(fetched).toEqual(["0050.TW", "BTCUSDT", "SPY"])

    const stored = bulkInsert.mock.calls.map(c => c[0]).sort()
    expect(stored).toEqual(["0050.TW", "BTCUSDT", "SPY"])
    // The source column records the FEED, not the asset type.
    expect(bulkInsert.mock.calls[0][1]).toBe("yahoo")
  })

  it("covers the whole eligibility window: the index fetch spans more than STALE_AGE_DAYS", async () => {
    findManySignals.mockResolvedValue([])
    await runOutcome()
    // An index shallower than the 120-day eligibility window plus its +33d
    // horizon could not price the oldest revisitable signal.
    const days = indexFetch.mock.calls[0][2] as number
    expect(days).toBeGreaterThan(120 + 33)
  })

  it("a dead index source is reported but does not stop the outcome fill", async () => {
    indexFetch.mockRejectedValue(new Error("yahoo down"))
    findManySignals.mockResolvedValue([{ ...entry, id: "still-filled" }])
    findManyOhlcv.mockResolvedValue(dailyBars(34))

    const result = await runOutcome()

    expect(result.indexRefreshFailed.sort()).toEqual(["0050.TW", "BTCUSDT", "SPY"])
    expect(updateSignal.mock.calls.map(c => c[0].where.id)).toEqual(["still-filled"])
    expect(result.failed).toBe(0)
  })

  it("reports pending and failed counts so the caller can tell a silent no-op from a good run", async () => {
    findManySignals.mockResolvedValue([
      { ...entry, id: "ok",  symbol: "HOOD" },   // `entry` is itself PYPL
      { ...entry, id: "bad", symbol: "PYPL" },
    ])
    findManyOhlcv.mockImplementation(({ where }: { where: { symbol: string } }) =>
      where.symbol === "PYPL" ? Promise.reject(new Error("boom")) : Promise.resolve(dailyBars(34)))

    download(Object.fromEntries(INDEXES.map(s => [s, dailyBars(34)])))
    const result = await runOutcome()
    expect(result.pending).toBe(2)
    expect(result.symbolFetchFailed.sort()).toEqual(["HOOD", "PYPL"])
    expect(result.failed).toBe(1)
    expect(result.indexRefreshFailed).toEqual([])
  })
})

// ─── corrections ─────────────────────────────────────────────────────────────

describe("runOutcome — stored results are corrected from fresh prices", () => {
  const D = (s: string) => new Date(`${s}T00:00:00.000Z`)
  const bars = (rows: [string, number][]) => rows.map(([d, c]) =>
    ({ date: d, open: c, high: c, low: c, close: c, volume: 1 }))
  const done = { benchmark_5d: 0, benchmark_10d: 0, benchmark_20d: 0, outcome_computed_at: D("2026-12-03") }
  const flat = bars([["2026-11-04", 700], ["2026-11-11", 700], ["2026-11-18", 700], ["2026-12-02", 700]])
  /** The production row: close 60.20, results stored through 12-02 from a mid-session 60.19. */
  const pypl = {
    id: "p", symbol: "PYPL", asset_type: "stock", signal: "golden_cross",
    signal_date: D("2026-11-04"), close_price: 60.2,
    outcome_5d: 1, outcome_10d: 2, outcome_20d: -0.02, ...done,
  }
  const pyplBars = bars([["2026-11-04", 60.2], ["2026-11-11", 60.802], ["2026-11-18", 61.404], ["2026-12-02", 58.99]])
  const run = async (row: object, prices: Record<string, unknown[]>, cache: unknown[] = []) => {
    findManySignals.mockResolvedValue([row])
    findManyOhlcv.mockResolvedValue(cache)
    updateSignal.mockReset(); updateSignal.mockResolvedValue(undefined)
    indexFetch.mockImplementation(async (s: string) => { if (!prices[s]) throw new Error("down"); return prices[s] })
    const result = await runOutcome()
    return { result, data: updateSignal.mock.calls[0]?.[0].data }
  }

  it("PYPL 11-04: the 20-day result becomes -2.01%, the correct ones stay as they are", async () => {
    const { result, data } = await run(pypl, { PYPL: pyplBars, SPY: flat })
    expect(data.outcome_20d).toBeCloseTo(-2.01, 2)
    expect(data).toMatchObject({ outcome_5d: 1, outcome_10d: 2 })
    expect(result.corrected).toBe(1)
  })

  it("nothing to change → the row is not written", async () => {
    const { result } = await run({ ...pypl, outcome_20d: (58.99 / 60.2 - 1) * 100 }, { PYPL: pyplBars, SPY: flat })
    expect(updateSignal).not.toHaveBeenCalled()
    expect(result.corrected).toBe(0)
  })

  it("the starting price is that day's close, not the mid-session price in the alert (HOOD 04-30)", async () => {
    const { data } = await run({ ...pypl, close_price: 73.628, outcome_20d: null },
      { PYPL: bars([["2026-11-04", 72.89], ["2026-12-02", 84.84]]), SPY: flat })
    expect(data.outcome_20d).toBeCloseTo(16.39, 2)
    expect(data).not.toHaveProperty("close_price")
  })

  it("a 4-for-1 split after the signal is not a 75% crash", async () => {
    const { data } = await run({ ...pypl, close_price: 400, outcome_20d: null },
      { PYPL: bars([["2026-11-04", 100], ["2026-12-02", 103]]), SPY: flat })
    expect(data.outcome_20d).toBeCloseTo(3)
  })

  it("download failed → a different price in the cache does not overrule the stored result", async () => {
    const cache = pyplBars.map(b => ({ ...b, date: D(b.date) }))
    const { result } = await run(pypl, { SPY: flat }, cache)
    expect(updateSignal).not.toHaveBeenCalled()
    expect(result).toMatchObject({ corrected: 0, failed: 0, symbolFetchFailed: ["PYPL"] })
  })

  it("the signal day itself is missing from the download → nothing stored is overruled", async () => {
    await run(pypl, { PYPL: pyplBars.slice(1), SPY: flat })
    expect(updateSignal).not.toHaveBeenCalled()
  })

  it("a shorter download never erases a stored result", async () => {
    await run(pypl, { PYPL: pyplBars.slice(0, 3), SPY: flat })
    expect(updateSignal).not.toHaveBeenCalled()
  })

  it("the index has no bar for the signal day → a stored benchmark is not overruled", async () => {
    const spy = bars([["2026-11-05", 650], ["2026-11-11", 700], ["2026-11-18", 700], ["2026-12-02", 714]])
    await run({ ...pypl, outcome_20d: (58.99 / 60.2 - 1) * 100 }, { PYPL: pyplBars, SPY: spy })
    expect(updateSignal).not.toHaveBeenCalled()
  })

  it("two runs at once: the one whose download failed cannot undo the other's correction", async () => {
    const stored: Record<string, unknown> = { ...pypl, outcome_5d: 9, outcome_20d: null }
    findManySignals.mockImplementation(async () => [{ ...stored }])
    updateSignal.mockImplementation(async ({ where, data }: { where: { outcome_computed_at: Date | null }; data: object }) => {
      if (+(stored.outcome_computed_at as Date) !== +where.outcome_computed_at!) return { count: 0 }
      Object.assign(stored, data); return { count: 1 }
    })
    const cache = pyplBars.map(b => ({ ...b, date: D(b.date), close: b.close * 1.1 }))
    findManyOhlcv.mockImplementation(async () => { await new Promise(r => setTimeout(r, 30)); return cache })
    let n = 0
    indexFetch.mockImplementation(async (s: string) => {
      if (s === "PYPL") { if (++n === 2) throw new Error("throttled"); return pyplBars }
      return flat
    })
    const results = await Promise.all([runOutcome(), runOutcome()])
    expect(stored.outcome_5d).toBeCloseTo(1)
    expect(stored.outcome_20d).toBeCloseTo(-2.01, 2)
    expect(results.map(r => r.corrected).sort()).toEqual([0, 1])
    expect(results.map(r => r.failed)).toEqual([0, 0])
  })

  it("a correction another run got to first is not counted", async () => {
    findManySignals.mockResolvedValue([pypl]); findManyOhlcv.mockResolvedValue([])
    updateSignal.mockReset(); updateSignal.mockResolvedValue({ count: 0 })
    indexFetch.mockImplementation(async (s: string) => s === "PYPL" ? pyplBars : flat)
    expect(await runOutcome()).toMatchObject({ corrected: 0, failed: 0 })
    expect(updateSignal).toHaveBeenCalledTimes(1)
  })

  it("benchmarks are corrected the same way", async () => {
    const spy = bars([["2026-11-04", 700], ["2026-11-11", 700], ["2026-11-18", 700], ["2026-12-02", 714]])
    const { data } = await run({ ...pypl, outcome_20d: (58.99 / 60.2 - 1) * 100 }, { PYPL: pyplBars, SPY: spy })
    expect(data.benchmark_20d).toBeCloseTo(2)
  })

  it("downloads each symbol once, however many signals it has", async () => {
    findManySignals.mockResolvedValue([pypl, { ...pypl, id: "p2" }, { ...pypl, id: "s", symbol: "SPY" }])
    findManyOhlcv.mockResolvedValue([])
    indexFetch.mockReset(); indexFetch.mockResolvedValue(pyplBars)
    await runOutcome()
    const asked = indexFetch.mock.calls.map(c => c[0]).sort()
    expect(asked).toEqual(["0050.TW", "BTCUSDT", "PYPL", "SPY"])
  })
})

describe("settleOutcome", () => {
  it("ignores rounding noise", () => {
    expect(settleOutcome(5, 5.009, true)).toBe(5)
    expect(settleOutcome(5, 5.02, true)).toBe(5.02)
  })
})

describe("a target day without a price", () => {
  const at = (lag: number) => [{ date: addDays(SIGNAL, 7 + lag), close: 107 }]
  it("waits out the longest real closure, Lunar New Year", () => {
    expect(windowReturns(at(MAX_TARGET_LAG_DAYS), 100, SIGNAL).d5).toBeCloseTo(7)
  })
  it("beyond that the data is missing, so the result stays empty", () => {
    expect(windowReturns(at(MAX_TARGET_LAG_DAYS + 1), 100, SIGNAL).d5).toBeNull()
  })
})

// ─── firstCloseOnOrAfter (regression: exact-date boundary) ───────────────────

describe("firstCloseOnOrAfter", () => {
  it("includes a bar exactly on the target date", () => {
    const rows = [{ date: addDays(SIGNAL, WINDOW_CAL_DAYS.d5), close: 111 }]
    expect(firstCloseOnOrAfter(rows, addDays(SIGNAL, 7))).toBe(111)
  })
})
