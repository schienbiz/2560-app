/**
 * sendOnce — a signal is neither lost when a run is cut off mid-send nor sent
 * twice when the platform's answer goes missing.
 *
 * Only the table and the network are faked. The claim, the retry and the
 * classification of failures all run for real.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

interface Row {
  user_id: string; platform: string; symbol: string; signal: string; signal_date: Date
  sent_at: Date; pending_since: Date | null
}
const rows = new Map<string, Row>()
let dbDown = 0                       // fail this many settling writes
type Where = Omit<Row, "sent_at" | "pending_since"> & { pending_since?: { lte: Date } | Date }
const held = (r: Row, w: Where) => !w.pending_since || (!!r.pending_since &&
  (w.pending_since instanceof Date ? +r.pending_since === +w.pending_since : r.pending_since <= w.pending_since.lte))
const id = (r: Omit<Where, "pending_since">) => [r.user_id, r.platform, r.symbol, r.signal, r.signal_date.toISOString()].join("|")

vi.mock("../src/db.js", () => ({
  db: {
    signalNotification: {
      create: async ({ data }: { data: Row }) => {
        if (rows.has(id(data))) throw Object.assign(new Error("dup"), { code: "P2002" })
        rows.set(id(data), { ...data, sent_at: new Date() })
      },
      updateMany: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
        if (data.pending_since === null && dbDown > 0) { dbDown--; throw new Error("db down") }
        const r = rows.get(id(where))
        if (!r) return { count: 0 }
        if (!held(r, where)) return { count: 0 }
        Object.assign(r, data)
        return { count: 1 }
      },
      findFirst: async ({ where }: { where: Where }) => rows.get(id(where)) ?? null,
      deleteMany: async ({ where }: { where: Where }) => {
        const r = rows.get(id(where))
        return { count: r && held(r, where) && rows.delete(id(where)) ? 1 : 0 }
      },
    },
    watchlistItem: { findMany: async () => [] },
    watchlist:     { findMany: async () => [] },
  },
}))

import { sendOnce, retryKeyFor, MAYBE_DUPLICATE } from "../cron/send-once.js"
import { claimNotification, confirmNotification, releaseNotification, markUnconfirmed, CLAIM_LEASE_MS } from "../src/utils/notify-dedup.js"
import type { NotificationKey } from "../src/utils/notify-dedup.js"

const LINE_USER = "U" + "0".repeat(32)
const key = (platform: "line" | "telegram"): NotificationKey => ({
  userId: platform === "line" ? LINE_USER : "1234567890", platform,
  symbol: "2330.TW", signal: "golden_cross", signalDate: new Date("2026-12-31T00:00:00Z"),
})

type Step = number | "lost" | "refused"
const sent: { url: string; retryKey?: string; text: string }[] = []
let script: Step[] = []
function lostAnswer() { return Object.assign(new Error("timed out"), { name: "TimeoutError" }) }
function refused() { return Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }) }

const run = async <T>(p: Promise<T>, ms = 5_000): Promise<T> => {
  p.catch(() => undefined)
  await vi.advanceTimersByTimeAsync(ms)
  return p
}
const row = () => [...rows.values()][0]
const compose = vi.fn(async () => "訊號")

describe("sendOnce", () => {
  beforeEach(() => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-31T06:07:00Z"))
    rows.clear(); sent.length = 0; script = []; dbDown = 0; compose.mockClear()
    vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", "t"); vi.stubEnv("TELEGRAM_BOT_TOKEN", "t")
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const step = script.shift() ?? 200
      const body = JSON.parse(init.body as string)
      sent.push({ url, text: body.text ?? body.messages[0].text,
                  retryKey: (init.headers as Record<string, string>)["X-Line-Retry-Key"] })
      if (step === "lost") throw lostAnswer()
      if (step === "refused") throw refused()
      return { ok: step < 400, status: step, text: async () => "body" } as Response
    }))
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks() })

  it("sends once, settles the claim, and a later run neither composes nor sends", async () => {
    expect(await run(sendOnce(key("telegram"), compose))).toBe("sent")
    expect(row().pending_since).toBeNull()
    vi.setSystemTime(Date.now() + 3 * CLAIM_LEASE_MS)
    expect(await run(sendOnce(key("telegram"), compose))).toBe("skipped")
    expect(compose).toHaveBeenCalledTimes(1)
    expect(sent).toHaveLength(1)
  })

  it("a run killed while composing leaves nothing behind", async () => {
    void sendOnce(key("telegram"), () => new Promise<string>(() => undefined))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(rows.size).toBe(0)
    expect(await run(sendOnce(key("telegram"), compose))).toBe("sent")
  })

  it("a run killed while sending: the scheduler's retry 20s later waits, then sends with a warning", async () => {
    await claimNotification(key("telegram"))          // …and the process dies here
    vi.setSystemTime(Date.now() + 20_000)
    const retry = sendOnce(key("telegram"), compose)
    await vi.advanceTimersByTimeAsync(CLAIM_LEASE_MS - 20_000 - 1_000)
    expect(sent).toHaveLength(0)                      // the other sender could still be alive
    expect(await run(retry)).toBe("sent")
    expect(sent).toHaveLength(1)
    expect(sent[0].text).toBe(`${MAYBE_DUPLICATE}\n訊號`)
    expect(row().pending_since).toBeNull()
  })

  it("a run that meets a slow but living sender waits, sees it delivered, and stays quiet", async () => {
    await claimNotification(key("telegram"))
    const second = sendOnce(key("telegram"), compose)
    await vi.advanceTimersByTimeAsync(10_000)
    await confirmNotification(key("telegram"))
    expect(await run(second, CLAIM_LEASE_MS)).toBe("skipped")
    expect(compose).not.toHaveBeenCalled()
    expect(sent).toHaveLength(0)
  })

  it("a timer that fires a moment early does not turn the wait into a skip", async () => {
    // Node may wake a timer up to a millisecond before Date.now() gets there.
    await claimNotification(key("telegram"))
    const real = globalThis.setTimeout
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms = 0) => real(fn, ms > 1 ? ms - 1 : ms)) as never)
    expect(await run(sendOnce(key("telegram"), compose), CLAIM_LEASE_MS + 1_000)).toBe("sent")
  })

  it("…nor at the end of a second sender's lease, which ends where the waiting does", async () => {
    const start = Date.now()
    await claimNotification(key("telegram"))
    const real = globalThis.setTimeout
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms = 0) => real(fn, ms > 1 ? ms - 1 : ms)) as never)
    const waiting = sendOnce(key("telegram"), compose)
    await vi.advanceTimersByTimeAsync(CLAIM_LEASE_MS - 1)
    row().pending_since = new Date(start + CLAIM_LEASE_MS + 1)      // taken over, and that run dies too
    expect(await run(waiting, CLAIM_LEASE_MS + 1_000)).toBe("sent")
  })

  it("does not wait for ever on a claim that keeps changing hands", async () => {
    await claimNotification(key("telegram"))
    const waiting = sendOnce(key("telegram"), compose)
    for (let i = 0; i < 4; i++) { await vi.advanceTimersByTimeAsync(CLAIM_LEASE_MS - 1_000); row().pending_since = new Date() }
    expect(await run(waiting, 0)).toBe("skipped")
    expect(sent).toHaveLength(0)
  })

  it.each(["release", "unconfirmed"])("a stalled sender waking up after a takeover cannot undo the delivery (%s)", async how => {
    const stalled = await claimNotification(key("telegram"))
    vi.setSystemTime(Date.now() + CLAIM_LEASE_MS + 1_000)
    const taker = await claimNotification(key("telegram"))
    const undo = (c: typeof stalled) => how === "release" ? releaseNotification(key("telegram"), c!) : markUnconfirmed(key("telegram"), c!)
    await undo(stalled)                                // while the taker is still sending…
    expect(row().pending_since).toEqual(taker!.since)
    await confirmNotification(key("telegram"))
    await undo(stalled)                                // …and after it has delivered
    expect(row().pending_since).toBeNull()
  })

  it("two runs taking over the same dead claim: exactly one sends", async () => {
    await claimNotification(key("telegram"))
    vi.setSystemTime(Date.now() + CLAIM_LEASE_MS)
    const out = await run(Promise.all([1, 2, 3].map(() => sendOnce(key("telegram"), compose))))
    expect(out.sort()).toEqual(["sent", "skipped", "skipped"])
    expect(sent).toHaveLength(1)
  })

  it("LINE: a lost answer is repeated with the same key, and 409 counts as delivered", async () => {
    script = ["lost", 409]
    expect(await run(sendOnce(key("line"), compose))).toBe("sent")
    expect(sent).toHaveLength(2)
    expect(sent[0].retryKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(sent[1]).toEqual(sent[0])
    expect(row().pending_since).toBeNull()
  })

  it("LINE: lost, then could not even connect → still unknown, because the first may have arrived", async () => {
    script = ["lost", "refused"]
    await expect(run(sendOnce(key("line"), compose))).rejects.toThrow(/no answer/)
    expect(rows.size).toBe(1)
    script = [409]
    expect(await run(sendOnce(key("line"), compose))).toBe("sent")
    expect(new Set(sent.map(s => s.retryKey)).size).toBe(1)
    expect(sent.at(-1)!.text).toBe("訊號")            // LINE itself prevents the duplicate
  })

  it("LINE: once the key has expired there is no protection, so the warning is added", async () => {
    script = ["lost", "lost"]
    await expect(run(sendOnce(key("line"), compose))).rejects.toThrow()
    vi.setSystemTime(Date.now() + 25 * 3600_000)
    expect(await run(sendOnce(key("line"), compose))).toBe("sent")
    expect(sent.at(-1)!.text).toContain(MAYBE_DUPLICATE)
  })

  it.each(["lost", 502] as Step[])("Telegram: %s is not repeated in the same run; the next run may, with a warning", async step => {
    script = [step]
    await expect(run(sendOnce(key("telegram"), compose))).rejects.toThrow()
    expect(sent).toHaveLength(1)
    expect(await run(sendOnce(key("telegram"), compose))).toBe("sent")
    expect(sent[1].text).toContain(MAYBE_DUPLICATE)
  })

  it.each(["refused", 429, 400] as Step[])("Telegram: %s certainly did not arrive → claim given back, no warning later", async step => {
    script = [step]
    await expect(run(sendOnce(key("telegram"), compose))).rejects.toThrow()
    expect(rows.size).toBe(0)
    expect(await run(sendOnce(key("telegram"), compose))).toBe("sent")
    expect(sent[1].text).toBe("訊號")
  })

  it("an unknown attempt stays unknown when the next one is plainly refused", async () => {
    script = ["lost", "refused"]
    for (let i = 0; i < 2; i++) await expect(run(sendOnce(key("telegram"), compose))).rejects.toThrow()
    expect(await run(sendOnce(key("telegram"), compose))).toBe("sent")
    expect(sent.at(-1)!.text).toContain(MAYBE_DUPLICATE)
  })

  it("settling survives a database blip, so a delivered alert is not sent again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    dbDown = 2
    expect(await run(sendOnce(key("telegram"), compose))).toBe("sent")
    expect(row().pending_since).toBeNull()
  })

  it("a blocked recipient gives the claim back", async () => {
    script = [403]
    expect(await run(sendOnce(key("telegram"), compose))).toBe("deactivated")
    expect(rows.size).toBe(0)
  })
})

describe("retryKeyFor", () => {
  it("is stable, and differs when any part differs", () => {
    expect(retryKeyFor("a", "b")).toBe(retryKeyFor("a", "b"))
    expect(retryKeyFor("a", "b")).not.toBe(retryKeyFor("ab", ""))
  })
})
