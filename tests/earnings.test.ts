/**
 * Next-earnings line on US cross notifications (src/services/earnings.ts).
 *
 * Every reportText below is VERBATIM from api.nasdaq.com/api/analyst/<SYM>/earnings-date,
 * captured 2026-12-12. The parser reads a free-text English sentence, so a
 * hand-written fixture would only prove the regex matches the author's guess
 * of the wording.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import {
  parseNextEarnings, earningsLine, usEasternDate, fetchNextEarnings, _resetEarningsMemo,
} from "../src/services/earnings.js"

const wrap = (reportText: string) => ({ data: { reportText }, message: null, status: { rCode: 200 } })

const MU_EXPECTED_AFTER_CLOSE = wrap(
  "Micron Technology, Inc. Common Stock is expected* to report earnings on  12/17/2026 after market close.  The report will be for the fiscal Quarter ending Nov 2026.  According to Zacks Investment Research, based on  8 analysts'  forecasts, the consensus EPS forecast for the quarter is $38.01.  The reported EPS for the same quarter last year was $4.61.",
)
const ACN_EXPECTED_BEFORE_OPEN = wrap(
  "Accenture plc Class A Ordinary Shares (Ireland) is expected* to report earnings on  12/17/2026 before market open.  The report will be for the fiscal Quarter ending Nov 2026.  According to Zacks Investment Research, based on  8 analysts'  forecasts, the consensus EPS forecast for the quarter is $3.9.  The reported EPS for the same quarter last year was $3.94.",
)
// Captured with the text cut by the probe at ~350 chars; the date sentence is complete.
const PYPL_ESTIMATED = wrap(
  "PayPal Holdings, Inc. Common Stock is estimated to report earnings on  02/02/2027. The upcoming earnings date is derived from an algorithm based on a company's historical reporting dates. Our vendor, Zacks Investment Research, might revise this date in the future, once the company announces the actual earnings date.",
)
const RDW_NONE = wrap("Our vendor, Zacks Investment Research, hasn't provided us with the upcoming earnings report date.")

describe("parseNextEarnings — live Nasdaq wordings", () => {
  it("expected* + after market close", () => {
    expect(parseNextEarnings(MU_EXPECTED_AFTER_CLOSE)).toEqual({ date: "2026-12-17", projected: false, session: "post" })
  })

  it("expected* + before market open", () => {
    expect(parseNextEarnings(ACN_EXPECTED_BEFORE_OPEN)).toEqual({ date: "2026-12-17", projected: false, session: "pre" })
  })

  it("algorithmic 'is estimated to report' is flagged projected, no session", () => {
    expect(parseNextEarnings(PYPL_ESTIMATED)).toEqual({ date: "2027-02-02", projected: true, session: null })
  })

  it("no date provided → null", () => {
    expect(parseNextEarnings(RDW_NONE)).toBeNull()
  })

  it("an unfamiliar wording that still carries a date is treated as projected (the cautious label)", () => {
    const reworded = wrap("Foo Inc. is scheduled to report earnings on  03/04/2027 after market close.")
    expect(parseNextEarnings(reworded)).toEqual({ date: "2027-03-04", projected: true, session: "post" })
  })

  it("rejects an impossible calendar date instead of rolling it over", () => {
    expect(parseNextEarnings(wrap("X is expected* to report earnings on  02/30/2027 after market close."))).toBeNull()
  })

  it("non-object / missing fields → null, never throws", () => {
    for (const bad of [null, undefined, "html block page", 42, {}, { data: null }, { data: { reportText: 7 } }]) {
      expect(parseNextEarnings(bad)).toBeNull()
    }
  })
})

describe("earningsLine", () => {
  const confirmed = { date: "2026-12-17", projected: false, session: "post" as const }

  it("inside the 20d outcome window → ⚠️ with the reason", () => {
    const line = earningsLine(confirmed, "2026-12-12")!
    expect(line).toBe("⚠️ 預估下次財報 12/17 盤後（5 天後）— 20 個交易日內有財報，走勢可能由財報主導")
  })

  it("the window edge is inclusive: day 28 warns, day 29 does not", () => {
    expect(earningsLine({ ...confirmed, date: "2027-01-09" }, "2026-12-12")).toMatch(/^⚠️ .*28 天後/)
    expect(earningsLine({ ...confirmed, date: "2027-01-10" }, "2026-12-12")).toMatch(/^📅 .*29 天後/)
  })

  it("outside the window and projected → 📅 and says it is projected from history", () => {
    const line = earningsLine({ date: "2027-02-02", projected: true, session: null }, "2026-12-12")
    expect(line).toBe("📅 預估下次財報 02/02（52 天後，依歷史推算）")
  })

  it("before market open is labelled 盤前", () => {
    expect(earningsLine({ ...confirmed, session: "pre" }, "2026-12-12")).toContain("12/17 盤前")
  })

  it("report day says it is today, not 'next' — the scan runs after the close", () => {
    const line = earningsLine(confirmed, "2026-12-17")!
    expect(line).toBe("⚠️ 預估今天公布財報（12/17 盤後）— 走勢可能由財報主導")
    expect(line).not.toContain("下次")
    expect(earningsLine({ ...confirmed, projected: true, session: null }, "2026-12-17"))
      .toBe("⚠️ 預估今天公布財報（12/17，依歷史推算）— 走勢可能由財報主導")
  })

  it("a date already in the past gives no line — a stale projection is worse than none", () => {
    expect(earningsLine(confirmed, "2026-12-18")).toBeNull()
  })

  it("never claims the date is confirmed", () => {
    for (const n of [confirmed, { ...confirmed, projected: true }]) {
      const line = earningsLine(n, "2026-12-12")!
      expect(line).toContain("預估")
      expect(line).not.toMatch(/確定|已公布|官方/)
    }
  })
})

describe("usEasternDate", () => {
  it("uses the New York calendar, not UTC", () => {
    // 03:00 UTC on the 15th is still the evening of the 14th in New York.
    expect(usEasternDate(new Date("2026-12-15T03:00:00Z"))).toBe("2026-12-14")
    expect(usEasternDate(new Date("2026-12-15T06:00:00Z"))).toBe("2026-12-15")
  })
})

describe("fetchNextEarnings", () => {
  const fetchMock = vi.fn()
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

  beforeEach(() => {
    _resetEarningsMemo()
    fetchMock.mockReset()
    vi.stubGlobal("fetch", fetchMock)
    vi.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("parses a live-shaped response and asks the right URL with JSON headers", async () => {
    fetchMock.mockResolvedValue(json(MU_EXPECTED_AFTER_CLOSE))
    expect(await fetchNextEarnings("mu")).toEqual({ date: "2026-12-17", projected: false, session: "post" })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("https://api.nasdaq.com/api/analyst/MU/earnings-date")
    expect(init.headers.Accept).toBe("application/json")
  })

  it("non-200 → null, does not throw", async () => {
    fetchMock.mockResolvedValue(new Response("Access Denied", { status: 403 }))
    await expect(fetchNextEarnings("PYPL")).resolves.toBeNull()
  })

  it("network error → null, does not throw", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"))
    await expect(fetchNextEarnings("PYPL")).resolves.toBeNull()
  })

  it("a 200 HTML block page (not JSON) → null, does not throw", async () => {
    fetchMock.mockResolvedValue(new Response("<html>challenge</html>", { status: 200 }))
    await expect(fetchNextEarnings("PYPL")).resolves.toBeNull()
  })

  it("concurrent callers for the same symbol share one request", async () => {
    fetchMock.mockResolvedValue(json(PYPL_ESTIMATED))
    const [a, b, c] = await Promise.all([fetchNextEarnings("PYPL"), fetchNextEarnings("pypl"), fetchNextEarnings("PYPL")])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(a).toEqual(b)
    expect(b).toEqual(c)
  })

  it("a failure is not cached — the next caller tries again", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(json(PYPL_ESTIMATED))
    expect(await fetchNextEarnings("PYPL")).toBeNull()
    expect(await fetchNextEarnings("PYPL")).toEqual({ date: "2027-02-02", projected: true, session: null })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("a definitive 'no date' answer is cached", async () => {
    fetchMock.mockResolvedValue(json(RDW_NONE))
    expect(await fetchNextEarnings("RDW")).toBeNull()
    expect(await fetchNextEarnings("RDW")).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
