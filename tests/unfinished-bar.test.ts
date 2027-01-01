/**
 * A session still being traded has no close yet, and its running price must not
 * be used as one.
 *
 * Found in production on 2026-12-31: five stored closes (ASTS and HAE 07-08,
 * 0050.TW 07-17, 2317.TW 06-05, AAPL 09-08) were prices from the middle of the
 * session, up to 2.9% from the real close.
 *
 * The other half matters as much. With the running bar gone, the cached series
 * ends yesterday, and serving THAT to the scan after the bell would hide the day.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

const rows = new Map<string, { date: Date; fetched_at: Date } & Record<string, unknown>>()
vi.mock("../src/db.js", () => ({
  db: {
    ohlcvCache: {
      findMany: async () => [...rows.values()].sort((a, b) => a.date.getTime() - b.date.getTime()),
      upsert: (a: { create: { date: Date }; update: object }) => {
        const k = a.create.date.toISOString()
        rows.set(k, { ...rows.get(k), ...a.create, ...a.update, fetched_at: new Date() })
      },
    },
    $transaction: async () => undefined,   // the upserts above already ran
  },
}))

import { isUnfinishedBar, normalizeYahooBars, YahooFinanceAdapter, type YahooChartMeta } from "../src/adapters/yahoo.js"
import { isCacheStale } from "../src/cache.js"
// @ts-expect-error plain JS module, no types
import { CRON_SLOTS } from "../cf-worker/cron.js"
import { getOrFetchOHLCV, clearOhlcvMemo } from "../src/utils/ohlcv.js"

const at = (iso: string) => Date.parse(iso)
const s  = (iso: string) => at(iso) / 1000
const session = (start: string, end: string, lastTrade: string, gmtoffset: number): YahooChartMeta =>
  ({ gmtoffset, regularMarketTime: s(lastTrade), currentTradingPeriod: { regular: { start: s(start), end: s(end) } } })

const TW = (lastTrade: string) => session("2026-12-31T01:00:00Z", "2026-12-31T05:30:00Z", lastTrade, 28800)
const BAR = s("2026-12-31T01:00:00Z")

describe("isUnfinishedBar", () => {
  it("during the session → unfinished", () => {
    expect(isUnfinishedBar(BAR, TW("2026-12-31T03:10:00Z"), at("2026-12-31T03:10:05Z"))).toBe(true)
  })
  it("Yahoo stamps the running bar with the latest trade, not the bell → still unfinished", () => {
    expect(isUnfinishedBar(s("2026-12-31T03:10:00Z"), TW("2026-12-31T03:10:00Z"), at("2026-12-31T03:10:05Z"))).toBe(true)
  })
  it("a trade stamped at the bell → finished at once", () => {
    expect(isUnfinishedBar(BAR, TW("2026-12-31T05:30:00Z"), at("2026-12-31T05:31:00Z"))).toBe(false)
  })
  it("after the bell with only an earlier trade (late feed or a quiet stock) → waits 30 minutes", () => {
    const meta = TW("2026-12-31T05:12:00Z")
    expect(isUnfinishedBar(BAR, meta, at("2026-12-31T05:40:00Z"))).toBe(true)
    expect(isUnfinishedBar(BAR, meta, at("2026-12-31T06:00:00Z"))).toBe(false)
  })
  it("scan-tw at 06:07 sees today's bar even for a quiet stock", () => {
    expect(isUnfinishedBar(BAR, TW("2026-12-31T01:20:00Z"), at("2026-12-31T06:07:00Z"))).toBe(false)
  })
  it("yesterday's bar is finished while today's session runs", () => {
    expect(isUnfinishedBar(s("2026-12-30T01:00:00Z"), TW("2026-12-31T03:00:00Z"), at("2026-12-31T03:00:00Z"))).toBe(false)
  })
  it("days are the exchange's own: a US session that crosses into the next UTC day", () => {
    // Not a real session length; it only has to separate New York's day from UTC's.
    const late = session("2026-12-30T14:30:00Z", "2026-12-31T02:00:00Z", "2026-12-31T01:00:00Z", -18000)
    expect(isUnfinishedBar(s("2026-12-31T01:00:00Z"), late, at("2026-12-31T01:00:05Z"))).toBe(true)
  })
  it("no session times → keeps the bar, as before", () => {
    expect(isUnfinishedBar(BAR, undefined, at("2026-12-31T03:00:00Z"))).toBe(false)
    expect(isUnfinishedBar(BAR, { gmtoffset: 28800 }, at("2026-12-31T03:00:00Z"))).toBe(false)
  })
  it("normalizeYahooBars drops only the running bar", () => {
    const q = { open: [1, 1], high: [1, 1], low: [1, 1], close: [2175, 2150], volume: [1, 1] }
    const ts = [s("2026-12-30T01:00:00Z"), BAR]
    const dates = (now: string, last: string) => normalizeYahooBars(ts, q, 10, TW(last), at(now)).map(b => b.date)
    expect(dates("2026-12-31T03:00:00Z", "2026-12-31T03:00:00Z")).toEqual(["2026-12-30"])
    expect(dates("2026-12-31T06:07:00Z", "2026-12-31T05:30:00Z")).toEqual(["2026-12-30", "2026-12-31"])
  })
})

describe("a chart opened mid-session must not hide the day from the scan after the bell", () => {
  beforeEach(() => { vi.useFakeTimers(); rows.clear(); clearOhlcvMemo() })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  /** 80 sessions ending on `last`, answered the way Yahoo answers at the current clock. */
  function yahoo(last: string, open: string, close: string, gmtoffset: number) {
    const start = s(`${last}T${open}Z`), end = s(`${last}T${close}Z`)
    vi.stubGlobal("fetch", vi.fn(async () => {
      const now = Math.floor(Date.now() / 1000)
      const timestamp = Array.from({ length: 80 }, (_, i) => start - (79 - i) * 86_400)
      const price = now < end ? 999 : 150
      const c = timestamp.map((_, i) => (i === 79 ? price : 100))
      return new Response(JSON.stringify({ chart: { result: [{
        meta: { gmtoffset, regularMarketTime: Math.min(now, end), regularMarketPrice: price, currentTradingPeriod: { regular: { start, end } } },
        timestamp, indicators: { quote: [{ open: c, high: c, low: c, close: c, volume: c }] },
      }] } }))
    }))
  }
  const read = async (sym: string, now: string) => {
    vi.setSystemTime(at(now))
    const bars = await getOrFetchOHLCV(sym, "stock", 90, new YahooFinanceAdapter())
    return { date: bars.at(-1)!.date, close: bars.at(-1)!.close }
  }

  it.each([
    ["Taiwan",    "2330.TW", "2026-12-31", "01:00:00", "05:30:00",  28800, ["01:30", "05:20", "05:45"], "06:07"],
    ["US winter", "PYPL",    "2026-12-30", "14:30:00", "21:00:00", -18000, ["15:00", "20:55", "21:10"], "22:07"],
    ["US summer", "PYPL",    "2026-07-08", "13:30:00", "20:00:00", -14400, ["13:58", "19:59", "20:10"], "22:07"],
  ])("%s", async (_n, sym, day, open, close, off, looks, scan) => {
    yahoo(day, open, close, off)
    for (const t of looks) {
      for (const restarted of [false, true]) {              // served from memory, then from the database
        rows.clear(); clearOhlcvMemo()
        const early = await read(sym, `${day}T${t}:00Z`)
        expect(early.close).not.toBe(999)
        if (restarted) clearOhlcvMemo()
        expect(await read(sym, `${day}T${scan}:00Z`)).toEqual({ date: day, close: 150 })
      }
    }
  })
})

describe("a stock on its first day of trading", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
  it("is recognised as listed, though it has no close yet", async () => {
    vi.useFakeTimers(); vi.setSystemTime(at("2026-12-31T03:00:00Z"))
    const one = [10]
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ chart: { result: [{
      meta: TW("2026-12-31T03:00:00Z"), timestamp: [BAR],
      indicators: { quote: [{ open: one, high: one, low: one, close: one, volume: one }] } }] } }))))
    expect(await new YahooFinanceAdapter().probe("9999.TW")).toBe(true)
    expect(await new YahooFinanceAdapter().fetchOHLCV("9999.TW", 90)).toEqual([])
  })
})

describe("isCacheStale — each market's close ends a past-day series", () => {
  const bar = new Date("2026-07-07T00:00:00Z")
  const stale = (fetched: string, now: string) => isCacheStale(bar, new Date(fetched), "stock", at(now))
  it.each([["05:59", "06:00"], ["08:29", "08:30"], ["20:29", "20:30"], ["21:29", "21:30"], ["06:04", "06:05"], ["22:04", "22:05"]])("fetched %s → stale at %s", (f, n) => {
    expect(stale(`2026-07-08T${f}:00Z`, `2026-07-08T${n}:00Z`)).toBe(true)
    expect(stale(`2026-07-08T${f}:00Z`, `2026-07-08T${f}:59Z`)).toBe(false)
  })
  // A source that is late with the day leaves a series ending yesterday. Cached
  // after the close, it must still not reach the scan.
  it.each((CRON_SLOTS as { at: string; job: string }[]).filter(s => /^scan-(tw|us)$/.test(s.job)))("$job: nothing fetched before its last minutes is served to it", slot => {
    const scan = at(`2026-07-08T${slot.at}:00Z`) + 7 * 60_000     // the Worker fires at :07
    for (let m = 3; m <= 60; m++) expect(isCacheStale(bar, new Date(scan - m * 60_000), "stock", scan)).toBe(true)
  })
  it("no close in between → still fresh", () => {
    expect(stale("2026-07-08T22:07:00Z", "2026-07-09T05:59:00Z")).toBe(false)
    expect(stale("2026-07-08T08:30:00Z", "2026-07-08T20:29:00Z")).toBe(false)
  })
})
