/**
 * Front Worker cron dispatch. Rules it must hold:
 *  - shadow (anything but CRON_MODE="live") never calls a backend;
 *  - the slot table matches the hand-run workflows (the slot each one names);
 *  - a completed call is never replayed (only scans retry, and only when no
 *    answer or a non-2xx came back), and every failure alerts;
 *  - no slot can outlive the 15-minute cron wall limit.
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
// @ts-expect-error — plain JS module deployed by wrangler
import worker from "../cf-worker/worker.js"
// @ts-expect-error — plain JS module deployed by wrangler
import * as workerModule from "../cf-worker/worker.js"
// @ts-expect-error — plain JS module bundled into the Worker
import { CRON_SLOTS, slotsFor, cronMode, runJob as runJobRaw, cronWorstCaseMs, CRON_WALL_LIMIT_MS, WAKE_TRIES, GH_REPO, WAKE_TIMEOUT_MS, WAKE_GAP_MS, RETRY_GAP_MS, ALERT_TIMEOUT_MS, GH_DISPATCH_TIMEOUT_MS } from "../cf-worker/cron.js"

type Slot = { at: string; days: string; job: string; path: string; timeoutMs: number; retries: number }
const slot = (job: string) => (CRON_SLOTS as Slot[]).find(s => s.job === job)!

const ENV = {
  BACKEND: "https://primary.example",
  BACKEND_STANDBY: "https://standby.example",
  INTERNAL_SECRET: "test-secret",
  HEALTH_CHECK_BOT_TOKEN: "bot-token",
  HEALTH_CHECK_CHAT_ID: "42",
}

type Hit = { host: string; path: string; method: string; secret: string | null; body: string }
let hits: Hit[] = []

/** answer(path, nthCallToThatPath) → Response, or throw for "no response". */
function stubFetch(answer: (path: string, n: number) => Response | Promise<Response>) {
  const seen: Record<string, number> = {}
  vi.stubGlobal("fetch", async (input: Request | string, init?: RequestInit) => {
    const req = typeof input === "string" ? new Request(input, init) : input
    const u = new URL(req.url)
    const path = u.pathname + u.search
    hits.push({ host: u.hostname, path, method: req.method, secret: req.headers.get("x-internal-secret"), body: req.body ? await req.clone().text() : "" })
    if (u.hostname === "api.telegram.org") return new Response('{"ok":true}')
    seen[path] = (seen[path] ?? 0) + 1
    return answer(path, seen[path])
  })
}
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status })
const healthy = (path: string) => path === "/health" ? json({ ok: true }) : json({ ok: true })
const posts = () => hits.filter(h => h.method === "POST" && h.host !== "api.telegram.org")
const alerts = () => hits.filter(h => h.host === "api.telegram.org")
const noSleep = vi.fn(async () => {})
// Jobs go through the Worker's real fetch handler, failover included.
const runJob = (s: Slot, env: Record<string, string>, sleep = noSleep) =>
  runJobRaw(s, env, (req: Request) => worker.fetch(req, env), sleep)

afterEach(() => { vi.unstubAllGlobals(); hits = []; noSleep.mockClear(); vi.restoreAllMocks() })

describe("worker.js module shape", () => {
  // workerd treats every named export of the main module as an entrypoint and
  // will not start if one is not a function (2026-12-12: exporting a number
  // constant broke `wrangler dev` with "Incorrect type for map entry").
  it("exports only functions besides the default handler", () => {
    for (const [name, value] of Object.entries(workerModule)) {
      if (name === "default") continue
      expect([name, typeof value]).toEqual([name, "function"])
    }
  })

  it("the default handler has both fetch and scheduled", () => {
    expect(typeof worker.fetch).toBe("function")
    expect(typeof worker.scheduled).toBe("function")
  })
})

describe("slot table", () => {
  const utc = (iso: string) => Date.parse(iso)

  it("each slot fires at its own UTC time (2026-12-14 is a Monday)", () => {
    for (const s of CRON_SLOTS as Slot[]) {
      expect(slotsFor(utc(`2026-12-14T${s.at}:00Z`)).map((x: Slot) => x.job)).toEqual([s.job])
    }
  })

  it("weekday-only jobs skip UTC Saturday and Sunday; daily ones do not", () => {
    expect(slotsFor(utc("2026-12-12T22:00:00Z"))).toEqual([])                       // Sat: no scan-us
    expect(slotsFor(utc("2026-12-13T06:00:00Z"))).toEqual([])                       // Sun: no scan-tw
    expect(slotsFor(utc("2026-12-18T22:00:00Z")).map((x: Slot) => x.job)).toEqual(["scan-us"]) // Fri
    expect(slotsFor(utc("2026-12-13T00:00:00Z")).map((x: Slot) => x.job)).toEqual(["morning-summary"])
  })

  it("the other 41 half-hours of a weekday run nothing", () => {
    const due = new Set((CRON_SLOTS as Slot[]).map(s => s.at))
    let empty = 0
    for (let m = 0; m < 24 * 60; m += 30) {
      const at = `${String(Math.floor(m / 60)).padStart(2, "0")}:${m % 60 ? "30" : "00"}`
      if (!due.has(at)) { expect(slotsFor(utc(`2026-12-14T${at}:00Z`))).toEqual([]); empty++ }
    }
    expect(empty).toBe(41)
  })

  it("matches the slot each hand-run workflow names (drift guard)", () => {
    const dir = join(__dirname, "../.github/workflows")
    const found: { at: string; days: string; path: string }[] = []
    for (const f of readdirSync(dir)) {
      const y = readFileSync(join(dir, f), "utf8")
      // Only the URL actually called; comments in the files also mention /internal paths.
      const path = y.match(/\$\{APP\}(\/internal\/[a-z-]+(?:\?market=[a-z,]+)?)/)
      if (!path) continue
      const slotNote = y.match(/cf-worker\/cron\.js slot (\d\d:\d\d) UTC (daily|Mon–Fri)/)
      expect(slotNote, `${f} names no cron.js slot`).not.toBeNull()
      found.push({ at: slotNote![1], days: slotNote![2] === "Mon–Fri" ? "weekdays" : "daily", path: path[1] })
    }
    const table = (CRON_SLOTS as Slot[]).map(s => ({ at: s.at, days: s.days, path: s.path }))
    const key = (x: { at: string; path: string }) => `${x.at} ${x.path}`
    expect(found.length).toBe(7)
    expect([...found].sort((a, b) => key(a).localeCompare(key(b))))
      .toEqual([...table].sort((a, b) => key(a).localeCompare(key(b))))
  })

  it("no slot can outlive the 15-minute cron wall limit", () => {
    for (const s of CRON_SLOTS as Slot[]) expect(cronWorstCaseMs(s)).toBeLessThan(CRON_WALL_LIMIT_MS)
  })
})

describe("hand-over from GitHub schedules (Phase 1)", () => {
  const dir = join(__dirname, "../.github/workflows")
  const workflows = readdirSync(dir).map(f => ({ f, y: readFileSync(join(dir, f), "utf8") }))
  // The `on:` key itself (2 spaces), not the word in a comment.
  const SCHEDULE = /^ {2}schedule:\s*$/m
  const replaced = workflows.filter(w => /\$\{APP\}\/internal\//.test(w.y))
  // Job level (4 spaces): skips the whole job. A step-level `if:` (8 spaces) would not.
  const SKIP = /\n {4}if: github\.event_name != 'schedule'\n/
  const mode = readFileSync(join(__dirname, "../cf-worker/wrangler.toml"), "utf8").match(/^CRON_MODE\s*=\s*"([^"]*)"/m)?.[1]

  it("the seven jobs the Worker runs have no GitHub schedule, keep workflow_dispatch and the skip guard", () => {
    expect(replaced.map(w => w.f).sort()).toEqual(
      ["morning-summary.yml", "outcome.yml", "remind-us.yml", "remind.yml", "scan-crypto.yml", "scan-tw.yml", "scan-us.yml"])
    for (const w of replaced) {
      expect(w.y, w.f).not.toMatch(SCHEDULE)
      expect(w.y, w.f).toMatch(/^ {2}workflow_dispatch:/m)
      expect(w.y, w.f).toMatch(SKIP)
    }
  })

  it("only backup, health check and the weekly AI check keep a GitHub schedule (none calls a job)", () => {
    const kept = workflows.filter(w => SCHEDULE.test(w.y)).map(w => w.f).sort()
    expect(kept).toEqual(["ai-free-check.yml", "backup.yml", "health-check.yml"])
    for (const f of kept) expect(workflows.find(w => w.f === f)!.y, f).not.toMatch(SKIP)
  })

  it("wrangler.toml is live only while none of the seven can fire on a GitHub schedule (no double morning summary)", () => {
    expect(["live", "shadow"]).toContain(mode)
    if (mode === "live") for (const w of replaced) {
      expect(SCHEDULE.test(w.y) && !SKIP.test(w.y), w.f).toBe(false)
    }
  })
})

describe("mode", () => {
  it("only the exact string 'live' is live", () => {
    expect(cronMode({})).toBe("shadow")
    expect(cronMode({ CRON_MODE: "shadow" })).toBe("shadow")
    for (const v of ["LIVE", "Live", "true", "1", "live "]) expect(cronMode({ CRON_MODE: v })).toBe("shadow")
    expect(cronMode({ CRON_MODE: "live" })).toBe("live")
  })

  it("shadow logs the firing (scheduled time, lag, jobs) and touches no backend", async () => {
    stubFetch(healthy)
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const scheduledTime = Date.parse("2026-12-14T00:00:00Z")
    // fired 31 min late: still the 00:00 job, judged by the SCHEDULED time
    vi.spyOn(Date, "now").mockReturnValue(scheduledTime + 31 * 60_000)
    await worker.scheduled({ scheduledTime, cron: "*/30 * * * *" }, { ...ENV, CRON_MODE: "shadow" }, {}, noSleep)
    expect(hits).toEqual([])
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({
      cron: "shadow", scheduledTime: "2026-12-14T00:00:00.000Z", lagMs: 1_860_000, jobs: ["morning-summary"],
    })
  })
})

describe("live run", () => {
  it("wakes the backend, then POSTs the job with the secret; success sends no alert", async () => {
    stubFetch(healthy)
    vi.spyOn(console, "log").mockImplementation(() => {})
    await worker.scheduled({ scheduledTime: Date.parse("2026-12-14T01:00:00Z") }, { ...ENV, CRON_MODE: "live" }, {}, noSleep)
    expect(hits.map(h => `${h.method} ${h.host}${h.path}`)).toEqual([
      "GET primary.example/health",
      "POST primary.example/internal/scan?market=crypto",
    ])
    expect(hits[1].secret).toBe("test-secret")
    expect(alerts()).toEqual([])
  })

  it("ok:false from the backend alerts once with the reason, and is not replayed", async () => {
    stubFetch(p => p === "/health" ? json({ ok: true }) : json({ ok: false, fetchFailed: ["AAPL"] }))
    vi.spyOn(console, "log").mockImplementation(() => {})
    await worker.scheduled({ scheduledTime: Date.parse("2026-12-14T22:00:00Z") }, { ...ENV, CRON_MODE: "live" }, {}, noSleep)
    expect(posts()).toHaveLength(1) // scans retry only when no answer came back
    expect(alerts()).toHaveLength(1)
    const msg = JSON.parse(alerts()[0].body)
    expect(msg.chat_id).toBe("42")
    expect(msg.text).toContain("scan-us 失敗（CF cron）")
    expect(msg.text).toContain("AAPL")
  })

  it("a scan with no response retries once after the gap, then succeeds without an alert", async () => {
    stubFetch((p, n) => { if (p !== "/health" && n === 1) throw new TypeError("network connection lost"); return json({ ok: true }) })
    const out = await runJob(slot("scan-tw"), ENV)
    expect(out).toEqual({ ok: true, attempts: 2 })
    expect(noSleep).toHaveBeenCalledWith(20_000)
  })

  it("a scan that never answers stops after 2 attempts", async () => {
    stubFetch(p => { if (p !== "/health") throw new TypeError("lost"); return json({ ok: true }) })
    const out = await runJob(slot("scan-crypto"), ENV)
    expect(out.ok).toBe(false)
    expect(out.attempts).toBe(2)
  })

  it("non-scan jobs never retry (remind/morning summary could double-send)", async () => {
    for (const job of ["remind", "remind-us", "morning-summary", "outcome"]) {
      hits = []
      stubFetch(p => { if (p !== "/health") throw new TypeError("lost"); return json({ ok: true }) })
      const out = await runJob(slot(job), ENV)
      expect([job, out.attempts]).toEqual([job, 1])
    }
  })

  it("a 200 that is not JSON fails and is not replayed", async () => {
    stubFetch(p => p === "/health" ? json({ ok: true }) : new Response("<html>challenge</html>"))
    const out = await runJob(slot("scan-us"), ENV)
    expect(out).toMatchObject({ ok: false, reason: "200 but not JSON", attempts: 1 })
  })

  it("an HTTP error on a scan is retried (curl -f --retry-all-errors parity)", async () => {
    stubFetch((p, n) => p === "/health" ? json({ ok: true }) : n === 1 ? new Response("bad gateway", { status: 502 }) : json({ ok: true }))
    expect(await runJob(slot("scan-us"), ENV)).toEqual({ ok: true, attempts: 2 })
  })

  it("a backend that never wakes still gets the job call after 4 tries (workflow parity)", async () => {
    stubFetch(p => { if (p === "/health") throw new TypeError("asleep"); return json({ ok: true }) })
    const out = await runJob(slot("outcome"), ENV)
    expect(out.ok).toBe(true)
    // each GET try also fails over to the standby, so count primary hits only
    expect(hits.filter(h => h.path === "/health" && h.host === "primary.example")).toHaveLength(WAKE_TRIES)
    expect(noSleep).toHaveBeenCalledTimes(WAKE_TRIES - 1)
  })

  it("a missing INTERNAL_SECRET calls nothing and alerts", async () => {
    stubFetch(healthy)
    vi.spyOn(console, "log").mockImplementation(() => {})
    const { INTERNAL_SECRET: _drop, ...noSecret } = ENV
    await worker.scheduled({ scheduledTime: Date.parse("2026-12-14T10:00:00Z") }, { ...noSecret, CRON_MODE: "live" }, {}, noSleep)
    expect(posts()).toEqual([])
    expect(JSON.parse(alerts()[0].body).text).toContain("INTERNAL_SECRET")
  })

  it("missing alert credentials log instead of throwing", async () => {
    stubFetch(p => p === "/health" ? json({ ok: true }) : json({ ok: false }))
    vi.spyOn(console, "log").mockImplementation(() => {})
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    const { HEALTH_CHECK_BOT_TOKEN: _t, ...noBot } = ENV
    await expect(worker.scheduled({ scheduledTime: Date.parse("2026-12-14T10:00:00Z") }, { ...noBot, CRON_MODE: "live" }, {}, noSleep)).resolves.toBeUndefined()
    expect(alerts()).toEqual([])
    expect(err.mock.calls[0][0]).toContain("alert-unsent")
  })

  it("a suspended primary fails the job over to the standby (shared failover path)", async () => {
    stubFetch(() => json({ ok: true }))
    vi.stubGlobal("fetch", async (req: Request) => {
      const u = new URL(req.url)
      hits.push({ host: u.hostname, path: u.pathname + u.search, method: req.method, secret: req.headers.get("x-internal-secret"), body: "" })
      if (u.hostname === "primary.example") return new Response("suspended", { status: 503, headers: { "x-render-routing": "suspend" } })
      return json({ ok: true })
    })
    const out = await runJob(slot("remind"), ENV)
    expect(out.ok).toBe(true)
    expect(posts().map(h => h.host)).toEqual(["primary.example", "standby.example"])
    expect(posts()[1].secret).toBe("test-secret")
  })
})

describe("trigger time: :07 and :37 (off the top-of-hour peak)", () => {
  const toml = readFileSync(join(__dirname, "../cf-worker/wrangler.toml"), "utf8")
  it("wrangler.toml fires at 7,37", () => {
    expect(toml).toMatch(/^crons = \["7,37 \* \* \* \*"\]$/m)
  })
  it("a :07 / :37 firing runs the same slot as :00 / :30", () => {
    for (const s of CRON_SLOTS as Slot[]) {
      const [h, m] = s.at.split(":")
      const fired = `2026-12-14T${h}:${m === "00" ? "07" : "37"}:31Z`
      expect(slotsFor(Date.parse(fired)).map((x: Slot) => x.job), fired).toEqual([s.job])
    }
  })
})

describe("workflow via= (GitHub runner calls Render directly)", () => {
  const toml = readFileSync(join(__dirname, "../cf-worker/wrangler.toml"), "utf8")
  const tomlVar = (k: string) => toml.match(new RegExp(`^${k}\\s*=\\s*"([^"]+)"`, "m"))?.[1]
  const dir = join(__dirname, "../.github/workflows")
  const jobs = (CRON_SLOTS as Slot[]).map(s => ({ job: s.job, y: readFileSync(join(dir, `${s.job}.yml`), "utf8") }))
  it("every job workflow maps via to wrangler.toml's backends and defaults to the Worker", () => {
    const expected = `APP: \${{ inputs.via == 'primary' && '${tomlVar("BACKEND")}' || inputs.via == 'standby' && '${tomlVar("BACKEND_STANDBY")}' || secrets.APP_URL }}`
    for (const { job, y } of jobs) {
      expect(y, job).toContain(expected)
      expect(y, job).toMatch(/options: \[worker, primary, standby\]\n\s+default: worker/)
      expect(y, job).not.toMatch(/secrets\.APP_URL \}\}\//) // every call goes through ${APP}
    }
  })
})

describe("429 hand-off to GitHub", () => {
  const challenge = () => new Response("<title>Just a moment...</title>", { status: 429 })
  const DISPATCH = (job: string) => `/repos/${GH_REPO}/actions/workflows/${job}.yml/dispatches`
  const gh = () => hits.filter(h => h.host === "api.github.com")
  const live = { ...ENV, CRON_MODE: "live", GH_DISPATCH_TOKEN: "ghp_test" }
  const run = (at: string, env: Record<string, string> = live) => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    return worker.scheduled({ scheduledTime: Date.parse(at) }, env, {}, noSleep)
  }

  it("both backends answering a 429 challenge dispatches the workflow with via=primary and a 🟡 notice", async () => {
    stubFetch(p => p.startsWith("/repos/") ? new Response(null, { status: 204 }) : p === "/health" ? json({ ok: true }) : challenge())
    await run("2026-12-18T22:07:31Z")
    expect(gh().map(h => `${h.method} ${h.path}`)).toEqual([`POST ${DISPATCH("scan-us")}`])
    expect(JSON.parse(gh()[0].body)).toEqual({ ref: "main", inputs: { via: "primary" } })
    expect(alerts()).toHaveLength(1)
    const text = JSON.parse(alerts()[0].body).text
    expect(text).toContain("🟡")
    expect(text).toContain("scan-us")
  })

  it("a failed dispatch sends the 🔴 alert with GitHub's reason", async () => {
    stubFetch(p => p.startsWith("/repos/") ? new Response("Bad credentials", { status: 401 }) : p === "/health" ? json({ ok: true }) : challenge())
    await run("2026-12-17T00:37:31Z")
    const text = JSON.parse(alerts()[0].body).text
    expect(text).toContain("🔴 2560 remind 失敗")
    expect(text).toContain("GitHub 401")
  })

  it("without GH_DISPATCH_TOKEN nothing is dispatched and the 🔴 alert says why", async () => {
    stubFetch(p => p === "/health" ? json({ ok: true }) : challenge())
    const { GH_DISPATCH_TOKEN: _t, ...noToken } = live
    await run("2026-12-17T00:37:31Z", noToken)
    expect(gh()).toEqual([])
    expect(JSON.parse(alerts()[0].body).text).toContain("GH_DISPATCH_TOKEN is not set")
  })

  it("other failures (5xx, ok:false, no answer) are never handed off: the job may have run", async () => {
    for (const answer of [() => new Response("bad", { status: 502 }), () => json({ ok: false }), () => { throw new TypeError("lost") }]) {
      hits = []
      stubFetch(p => p.startsWith("/repos/") ? new Response(null, { status: 204 }) : p === "/health" ? json({ ok: true }) : answer())
      await run("2026-12-17T00:37:31Z")
      expect(gh()).toEqual([])
      expect(JSON.parse(alerts()[0].body).text).toContain("🔴")
    }
  })

  it("a successful job dispatches nothing", async () => {
    stubFetch(healthy)
    await run("2026-12-17T00:37:31Z")
    expect(gh()).toEqual([])
    expect(alerts()).toEqual([])
  })
})

describe("wall time with the hand-off", () => {
  it("worst case counts wake, every attempt, the GitHub dispatch and the alert, and stays under 15 min", () => {
    for (const sl of CRON_SLOTS as Slot[]) {
      const sum = WAKE_TRIES * WAKE_TIMEOUT_MS + (WAKE_TRIES - 1) * WAKE_GAP_MS
        + (sl.retries + 1) * sl.timeoutMs + sl.retries * RETRY_GAP_MS
        + GH_DISPATCH_TIMEOUT_MS + ALERT_TIMEOUT_MS
      expect(cronWorstCaseMs(sl), sl.job).toBe(sum)
      expect(sum, sl.job).toBeLessThan(CRON_WALL_LIMIT_MS)
    }
  })
})
