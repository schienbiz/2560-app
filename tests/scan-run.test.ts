/**
 * runScan behaviour — the file where the notification bugs actually lived and
 * which had no test of its own (scan-alert.test.ts only covers the two pure
 * string helpers).
 *
 * Two production facts drive these cases:
 *   - BTCUSDT is watched by two DISTINCT users on LINE and two more on
 *     Telegram, so a dedup keyed on the global SignalHistory row silently
 *     notifies one of them and drops the rest.
 *   - A symbol whose bars cannot be fetched is not merely late: the cron uses
 *     lookback=1, so by tomorrow the cross is no longer the last bar and it is
 *     never detected — while the run reported success.
 */

import { describe, it, expect, vi, beforeEach } from "vitest"

const findAlerts    = vi.fn()
/** Called with every SignalHistory row written; reject it to inject a DB fault. */
const historyWrite  = vi.fn()
const historyFirst  = vi.fn()
/**
 * The (symbol, signal_date, signal) unique constraint, enforced for real.
 *
 * The first version of this file mocked `upsert` as an always-resolving no-op,
 * so the suite stayed green through a P2002 race that turned production runs
 * red on 13 symbol-days — the same tautology the claim ledger below was built
 * to avoid, left in place for the table right next to it.
 */
const historyRows   = new Set<string>()
const rowKey = (d: { symbol: string; signal_date: Date; signal: string }) =>
  `${d.symbol}|${d.signal_date.toISOString()}|${d.signal}`
const uniqueViolation = () =>
  Object.assign(new Error("Unique constraint failed on the fields: (`symbol`,`signal_date`,`signal`)"), { code: "P2002" })
const pushLine      = vi.fn()
const pushTelegram  = vi.fn()
const adapterFetch  = vi.fn()
const claim         = vi.fn()
const release       = vi.fn()
const confirm       = vi.fn()
/** Recipients the mocked deliver() should report as permanently unreachable. */
const deactivateFor = new Set<string>()

vi.mock("../src/db.js", () => ({
  db: {
    watchlistAlert: { findMany: (...a: unknown[]) => findAlerts(...a) },
    signalHistory:  {
      // Prisma runs this upsert as SELECT then INSERT. The yield between them is
      // where concurrent alerts interleave in production, so it is modelled —
      // which is what lets this suite catch the race if the scan goes back to it.
      upsert: async ({ create }: { create: Parameters<typeof rowKey>[0] }) => {
        await historyWrite(create)
        const existed = historyRows.has(rowKey(create))
        await new Promise(r => setTimeout(r, 0))
        if (existed) return
        if (historyRows.has(rowKey(create))) throw uniqueViolation()
        historyRows.add(rowKey(create))
      },
      createMany: async ({ data, skipDuplicates }: { data: Parameters<typeof rowKey>[0][]; skipDuplicates?: boolean }) => {
        let count = 0
        for (const d of data) {
          await historyWrite(d)
          if (historyRows.has(rowKey(d))) {
            if (!skipDuplicates) throw uniqueViolation()
            continue
          }
          historyRows.add(rowKey(d))
          count++
        }
        return { count }
      },
      findFirst: (...a: unknown[]) => historyFirst(...a),
    },
  },
}))
vi.mock("../src/utils/ohlcv.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/utils/ohlcv.js")>()
  return { ...actual, getOrFetchOHLCV: (...a: unknown[]) => adapterFetch(...a) }
})
/** Real behaviour is covered in closed-days.test.ts; here only WHEN the scan asks matters. */
const closedDayCheck = vi.fn()
vi.mock("../src/utils/closed-days.js", () => ({ dropClosedDays: (...a: unknown[]) => closedDayCheck(...a) }))
vi.mock("../src/utils/notify-dedup.js", () => ({
  // send-once.test.ts covers the shortcut and the unknown-result path for real.
  CLAIM_LEASE_MS:      30_000,
  notificationState:   async () => "open",
  claimNotification:   async (...a: unknown[]) => (await claim(...a)) ? { kind: "new" } : null,
  confirmNotification: (...a: unknown[]) => confirm(...a),
  markUnconfirmed:     async () => undefined,
  releaseNotification: (...a: unknown[]) => release(...a),
}))
// Mirrors the real cron/notify.ts::deliver — it dispatches by platform and
// returns "sent" | "deactivated", propagating a transient failure as a throw.
vi.mock("../cron/notify.js", () => ({
  deliver: async (platform: string, userId: string, msg: string) => {
    if (deactivateFor.has(`${platform}:${userId}`)) return "deactivated"
    if (platform === "line") await pushLine(userId, msg)
    else await pushTelegram(userId, msg)
    return "sent"
  },
  maskRecipient: (s: string) => s,
}))
vi.mock("../src/services/ai.js", () => ({ notifyInsight: async () => "" }))
vi.mock("../src/services/news.js", () => ({
  fetchFearGreed: async () => null,
  scoreFearGreed: () => ({ score: 0, summary: "" }),
}))
vi.mock("../src/utils/strong-death.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/utils/strong-death.js")>()
  return { ...actual, evaluateStrongDeath: async () => null }
})
/** The network lookup is replaced; earningsLine (the wording) stays real, with "today" pinned. */
const earningsFetch = vi.fn()
vi.mock("../src/services/earnings.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/services/earnings.js")>()
  return {
    ...actual,
    fetchNextEarnings: (...a: unknown[]) => earningsFetch(...a),
    usEasternDate: () => "2026-12-12",
  }
})

import { runScan } from "../cron/scan.js"
import type { OHLCV } from "../src/engine/types.js"

/**
 * 80 bars that produce a golden cross on the LAST bar under MA5/MA10.
 *
 * Constructed so the claim is checkable by hand rather than by eyeballing a
 * chart: hold flat at V, then spike the final bar to S.
 *   previous bar: MA5 = MA10 = V                     → p_fast <= p_slow ✓
 *   final bar:    MA5 = (4V+S)/5, MA10 = (9V+S)/10
 *                 MA5 − MA10 = (S − V)/10 > 0        → c_fast >  c_slow ✓
 * With V=100, S=130: MA5 = 106, MA10 = 103. The cron scans with lookback=1, so
 * the cross must land on the very last bar or nothing fires at all — the first
 * version of this fixture rallied over ten bars and crossed several bars early,
 * which every assertion below would then have "passed" against zero sends.
 */
function crossingSeries(): OHLCV[] {
  const closes = Array(79).fill(100).concat([130])
  return closes.map((c, i) => ({
    date:   new Date(Date.UTC(2026, 5, 1) + i * 86_400_000).toISOString().slice(0, 10),
    open: c, high: c, low: c, close: c, volume: 1_000_000,
  }))
}

const alertFor = (user: string, platform: "line" | "telegram", symbol = "BTCUSDT") => ({
  fast_period: 5, slow_period: 10, on_golden: true, on_death: true,
  proximity_threshold: 0.015, active: true,
  watchlist: { user_id: user, platform, symbol, asset_type: "crypto", label: null },
})

/**
 * A real in-memory stand-in for the SignalNotification unique constraint.
 *
 * `claim.mockResolvedValue(true)` would make the multi-user assertions
 * tautological — they would pass even if the scan claimed a key with no user
 * in it, which is exactly the bug. This ledger enforces the constraint, so a
 * key missing `userId`/`platform` collapses four sends into one and the test
 * fails, as it should.
 */
const keyOf = (k: { userId: string; platform: string; symbol: string; signalDate: Date; signal: string }) =>
  `${k.userId}|${k.platform}|${k.symbol}|${k.signalDate.toISOString()}|${k.signal}`

describe("runScan", () => {
  let ledger: Set<string>

  beforeEach(() => {
  closedDayCheck.mockReset(); closedDayCheck.mockImplementation(async (_s: string, bars: unknown) => bars)
    vi.clearAllMocks()
    ledger = new Set()
    deactivateFor.clear()
    historyRows.clear()
    historyWrite.mockResolvedValue(undefined)
    historyFirst.mockResolvedValue(null)
    pushLine.mockResolvedValue(undefined)
    pushTelegram.mockResolvedValue(undefined)
    claim.mockImplementation(async (k: Parameters<typeof keyOf>[0]) => {
      const id = keyOf(k)
      if (ledger.has(id)) return false
      ledger.add(id)
      return true
    })
    release.mockImplementation(async (k: Parameters<typeof keyOf>[0]) => { ledger.delete(keyOf(k)) })
    adapterFetch.mockResolvedValue(crossingSeries())
    earningsFetch.mockResolvedValue(null)
  })

  describe("next-earnings line (US crosses only)", () => {
    /**
     * alertFor() hard-codes asset_type "crypto", which getMarket() checks FIRST —
     * so alertFor(…, "2330.TW") is bucketed as crypto, not Taiwan. The first cut
     * of the "Taiwan never looks it up" case used it and survived the mutation
     * that made Taiwan look it up. Stocks need asset_type "stock".
     */
    const stockAlert = (user: string, symbol: string) => ({
      ...alertFor(user, "telegram", symbol),
      watchlist: { user_id: user, platform: "telegram", symbol, asset_type: "stock", label: null },
    })
    const usAlert = (user: string, symbol = "PYPL") => stockAlert(user, symbol)

    it("a US cross carries the earnings line, looked up by the cross's symbol", async () => {
      earningsFetch.mockResolvedValue({ date: "2026-12-17", projected: false, session: "post" })
      findAlerts.mockResolvedValue([usAlert("u1")])

      const r = await runScan()

      expect(r.notified).toBe(1)
      expect(earningsFetch).toHaveBeenCalledWith("PYPL")
      expect(pushTelegram.mock.calls[0][1]).toContain(
        "⚠️ 預估下次財報 12/17 盤後（5 天後）— 20 個交易日內有財報，走勢可能由財報主導",
      )
    })

    it("crypto and Taiwan crosses never look it up", async () => {
      findAlerts.mockResolvedValue([
        alertFor("u1", "telegram", "BTCUSDT"),
        stockAlert("u2", "2330.TW"),
        stockAlert("u3", "8937.TWO"),
      ])
      const r = await runScan()
      expect(r.notified).toBe(3)
      expect(earningsFetch).not.toHaveBeenCalled()
      for (const [, msg] of pushTelegram.mock.calls) expect(msg).not.toContain("財報")
    })

    it("no date available → the notification still goes out, without the line", async () => {
      earningsFetch.mockResolvedValue(null)
      findAlerts.mockResolvedValue([usAlert("u1", "RDW")])
      const r = await runScan()
      expect(r.notified).toBe(1)
      expect(r.alertFailed).toBe(0)
      expect(pushTelegram.mock.calls[0][1]).not.toContain("財報")
    })

    it("a lookup that throws cannot take the notification down", async () => {
      earningsFetch.mockRejectedValue(new Error("boom"))
      findAlerts.mockResolvedValue([usAlert("u1")])
      const r = await runScan()
      expect(r.notified).toBe(1)
      expect(r.alertFailed).toBe(0)
      expect(release).not.toHaveBeenCalled()
    })

    it("the line sits after the action line, before the AI insight", async () => {
      earningsFetch.mockResolvedValue({ date: "2027-02-02", projected: true, session: null })
      findAlerts.mockResolvedValue([usAlert("u1")])
      await runScan()
      const lines: string[] = pushTelegram.mock.calls[0][1].split("\n")
      const action = lines.findIndex(l => l.includes("進場區"))
      const earn = lines.findIndex(l => l.startsWith("📅 預估下次財報 02/02（52 天後，依歷史推算）"))
      expect(action).toBeGreaterThanOrEqual(0)
      expect(earn).toBe(action + 1)
    })
  })

  it("re-checks for a closed day once every symbol is in, and scans what is left", async () => {
    findAlerts.mockResolvedValue([alertFor("U1", "line", "2330.TW"), alertFor("U1", "line", "2308.TW")])
    let fetched = 0
    adapterFetch.mockImplementation(async () => { await new Promise(r => setTimeout(r, fetched * 5)); fetched++; return crossingSeries() })
    closedDayCheck.mockImplementation(async (_s: string, bars: unknown[]) => {
      expect(fetched).toBe(2)
      return bars.slice(0, -1)            // the crossing bar was the closed day
    })
    const r = await runScan()
    expect(closedDayCheck).toHaveBeenCalledTimes(2)
    expect(r.notified).toBe(0)
  })

  it("detects the cross on the last bar (fixture sanity — otherwise these tests prove nothing)", async () => {
    findAlerts.mockResolvedValue([alertFor("u1", "telegram")])
    const r = await runScan()
    expect(r.notified).toBe(1)
    expect(historyRows.size).toBe(1)
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it("a cross the previous run missed goes out on the next one — late, labelled, keyed on the cross bar", async () => {
    // Yesterday's scan was handed a stale series and never saw the cross bar;
    // today the cross is second-newest. With lookback=1 it was lost for good
    // (SMR 10-02, RDW 10-09). One more flat bar at 130 keeps MA5 > MA10, so the
    // ONLY cross in the window is on the previous bar.
    const series = crossingSeries()
    const crossDay = series[series.length - 1].date
    series.push({ ...series[series.length - 1], date: "2026-08-20" })
    adapterFetch.mockResolvedValue(series)
    findAlerts.mockResolvedValue([alertFor("u1", "telegram")])

    const r = await runScan()

    expect(r.notified).toBe(1)
    expect(claim.mock.calls[0][0].signalDate.toISOString().slice(0, 10)).toBe(crossDay)
    expect(pushTelegram.mock.calls[0][1]).toContain(`交叉發生於 ${crossDay}`)
    expect([...historyRows][0]).toContain(crossDay)
  })

  it("a cross already sent is not sent again when it becomes the previous bar", async () => {
    findAlerts.mockResolvedValue([alertFor("u1", "telegram")])
    expect((await runScan()).notified).toBe(1)          // day of the cross

    const next = crossingSeries()
    next.push({ ...next[next.length - 1], date: "2026-08-20" })
    adapterFetch.mockResolvedValue(next)
    expect((await runScan()).notified).toBe(0)          // the day after

    expect(pushTelegram).toHaveBeenCalledTimes(1)
  })

  it("a cross on the newest bar carries no late label", async () => {
    findAlerts.mockResolvedValue([alertFor("u1", "telegram")])
    await runScan()
    expect(pushTelegram.mock.calls[0][1]).not.toContain("補送")
  })

  it("three people watching one symbol: all told, ONE history row, run stays green", async () => {
    // Production shape: BTCUSDT and 2330.TW each have three watchers. Every
    // alert writes the same (symbol, date, signal) row concurrently.
    findAlerts.mockResolvedValue([
      alertFor("line-a", "line"),
      alertFor("tg-a", "telegram"),
      alertFor("tg-b", "telegram"),
    ])

    const r = await runScan()

    expect(r.notified).toBe(3)
    expect(r.alertFailed).toBe(0)
    expect(historyRows.size).toBe(1)
    expect(release).not.toHaveBeenCalled()
  })

  it("a failure AFTER delivery keeps the claim, so a re-run cannot push it twice", async () => {
    // The push succeeded; recording it did not. Releasing the claim here (as the
    // scan used to) means anyone re-running the red workflow re-sends.
    historyWrite.mockRejectedValue(new Error("Can't reach database server"))
    findAlerts.mockResolvedValue([alertFor("u1", "telegram")])

    const r = await runScan()

    expect(r.notified).toBe(1)
    expect(r.alertFailed).toBe(1)
    expect(release).not.toHaveBeenCalled()
    expect(ledger.size).toBe(1)

    // The re-run someone makes after seeing the red run:
    historyWrite.mockResolvedValue(undefined)
    const again = await runScan()
    expect(again.notified).toBe(0)
    expect(pushTelegram).toHaveBeenCalledTimes(1)
  })

  it("the history row is written before the push, so a run killed right after it loses nothing", async () => {
    findAlerts.mockResolvedValue([alertFor("u1", "telegram")])
    let rowsAtPush = -1
    pushTelegram.mockImplementation(async () => { rowsAtPush = historyRows.size })
    await runScan()
    expect(rowsAtPush).toBe(1)
  })

  it("a history write that fails once is repeated after the push, and never holds the alert back", async () => {
    historyWrite.mockRejectedValueOnce(new Error("Can't reach database server"))
    findAlerts.mockResolvedValue([alertFor("u1", "telegram")])
    const r = await runScan()
    expect(r).toMatchObject({ notified: 1, alertFailed: 0 })
    expect(historyRows.size).toBe(1)
  })

  it("notifies EVERY user watching the symbol, not just the first one processed", async () => {
    findAlerts.mockResolvedValue([
      alertFor("line-a", "line"),
      alertFor("line-b", "line"),
      alertFor("tg-a", "telegram"),
      alertFor("tg-b", "telegram"),
    ])

    const r = await runScan()

    expect(r.notified).toBe(4)
    expect(pushLine.mock.calls.map(c => c[0]).sort()).toEqual(["line-a", "line-b"])
    expect(pushTelegram.mock.calls.map(c => c[0]).sort()).toEqual(["tg-a", "tg-b"])
  })

  it("claims per (user, platform), so the ledger can tell the four sends apart", async () => {
    findAlerts.mockResolvedValue([alertFor("u1", "line"), alertFor("u1", "telegram")])
    await runScan()
    const claimed = claim.mock.calls.map(c => `${c[0].userId}/${c[0].platform}/${c[0].signal}`)
    expect(claimed).toContain("u1/line/golden_cross")
    expect(claimed).toContain("u1/telegram/golden_cross")
  })

  it("does not send when the claim is already held (an earlier run alerted this user)", async () => {
    claim.mockResolvedValue(false)
    findAlerts.mockResolvedValue([alertFor("u1", "telegram")])
    const r = await runScan()
    expect(r.notified).toBe(0)
    expect(pushTelegram).not.toHaveBeenCalled()
    expect(r.deactivated).toEqual([])      // skipped is not the same as unreachable
  })

  it("releases the claim when the push fails, so a re-run can retry", async () => {
    pushTelegram.mockRejectedValue(new Error("Telegram push failed: 400"))
    findAlerts.mockResolvedValue([alertFor("u1", "telegram")])

    const r = await runScan()

    expect(release).toHaveBeenCalledTimes(1)
    expect(release.mock.calls[0][0]).toMatchObject({ userId: "u1", signal: "golden_cross" })
    expect(r.alertFailed).toBe(1)
    expect(r.notified).toBe(0)
    // The key is back in the pool — a re-run is not permanently blocked.
    expect(ledger.size).toBe(0)

    pushTelegram.mockResolvedValue(undefined)
    expect((await runScan()).notified).toBe(1)
  })

  it("reports a symbol whose bars could not be fetched instead of warning into the void", async () => {
    adapterFetch.mockRejectedValue(new Error("Yahoo fetch failed: 429 2330.TW"))
    findAlerts.mockResolvedValue([alertFor("u1", "telegram", "2330.TW")])

    const r = await runScan()

    expect(r.fetchFailed).toEqual(["2330.TW"])
    expect(r.notified).toBe(0)
  })

  it("treats an empty bar array as a fetch failure, not as a quiet market", async () => {
    adapterFetch.mockResolvedValue([])
    findAlerts.mockResolvedValue([alertFor("u1", "telegram", "2330.TW")])
    const r = await runScan()
    expect(r.fetchFailed).toEqual(["2330.TW"])
  })

  it("separates 'not enough history' from 'could not fetch'", async () => {
    adapterFetch.mockResolvedValue(crossingSeries().slice(-8))   // < slow_period + 5
    findAlerts.mockResolvedValue([alertFor("u1", "telegram", "SPCX")])

    const r = await runScan()

    expect(r.insufficientData).toEqual(["SPCX"])
    expect(r.fetchFailed).toEqual([])
    expect(r.notified).toBe(0)
  })

  /**
   * A recipient who blocked the bot is permanently unreachable. Counting that
   * as a failure would turn every scan red for as long as they stay on the
   * watchlist — and a dead-man alert that fires daily stops being read. The
   * first morning digest under the new reporting hit exactly this: 2 of 6
   * recipients were permanent (one blocked the bot, one was `dev-user`).
   */
  it("a permanently unreachable recipient is reported, not counted as a failure", async () => {
    deactivateFor.add("telegram:blocked")
    findAlerts.mockResolvedValue([alertFor("blocked", "telegram"), alertFor("ok", "telegram")])

    const r = await runScan()

    expect(r.deactivated).toEqual(["telegram:blocked"])
    expect(r.alertFailed).toBe(0)          // must NOT fail the run
    expect(r.notified).toBe(1)             // only the reachable one counts
    expect(pushTelegram.mock.calls.map(c => c[0])).toEqual(["ok"])
  })

  it("hands the claim back for a deactivated recipient — nothing was delivered", async () => {
    deactivateFor.add("telegram:blocked")
    findAlerts.mockResolvedValue([alertFor("blocked", "telegram")])

    await runScan()

    expect(release).toHaveBeenCalledTimes(1)
    expect(release.mock.calls[0][0]).toMatchObject({ userId: "blocked" })
    expect(ledger.size).toBe(0)
  })

  it("one symbol's failure does not stop the others", async () => {
    adapterFetch.mockImplementation(async (sym: string) => {
      if (sym === "2330.TW") throw new Error("Yahoo fetch failed: 429")
      return crossingSeries()
    })
    findAlerts.mockResolvedValue([
      alertFor("u1", "telegram", "2330.TW"),
      alertFor("u1", "telegram", "BTCUSDT"),
    ])

    const r = await runScan()

    expect(r.fetchFailed).toEqual(["2330.TW"])
    expect(r.notified).toBe(1)
  })
})
