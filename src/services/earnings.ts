/**
 * Next earnings date for a US stock, for the cross notification.
 *
 * Why it is in the message: the outcome a cross is judged on is its 20-trading-
 * day return (WINDOW_CAL_DAYS.d20 = 28 calendar days). A cross a few days
 * before an earnings report is mostly a bet on the report, not on the moving
 * averages, and the user should see that before acting on it.
 *
 * Source: Nasdaq's public analyst endpoint (data from Zacks), no key.
 *   GET https://api.nasdaq.com/api/analyst/{SYMBOL}/earnings-date
 * The date is only available inside an English sentence, `data.reportText`.
 * Shapes captured live 2026-12-12 (tests/earnings.test.ts keeps them verbatim):
 *   "… is expected* to report earnings on  12/17/2026 after market close. …"
 *   "… is expected* to report earnings on  12/17/2026 before market open. …"
 *   "… is estimated to report earnings on  02/02/2027. The upcoming earnings
 *      date is derived from an algorithm based on a company's historical
 *      reporting dates. …"
 *   "Our vendor, Zacks Investment Research, hasn't provided us with the
 *      upcoming earnings report date."                      (RDW, PL, FDX)
 * What the asterisk on "expected*" means is not stated anywhere we could read,
 * so neither form is presented as confirmed: the message always says 預估, and
 * the algorithmic form additionally says 依歷史推算. Any wording other than
 * "expected" is treated as the algorithmic kind — the cautious label.
 *
 * Failure policy: this is an extra line, never a reason to lose the
 * notification. Every failure (timeout, non-200, a block page, a reworded
 * sentence) returns null and the line is simply left out.
 */

import { fetchWithRetry } from "../adapters/http.js"
import { WINDOW_CAL_DAYS } from "../utils/outcome-math.js"

export interface NextEarnings {
  /** Report date, YYYY-MM-DD (US calendar date). */
  date: string
  /** true = Zacks projected it from past reporting dates ("is estimated to report"). */
  projected: boolean
  /** Session when the source gives one. */
  session: "pre" | "post" | null
}

const ENDPOINT = "https://api.nasdaq.com/api/analyst"
const TIMEOUT_MS = 5_000
/** A scan sends at most a handful of crosses; this only shares one lookup between watchers of a symbol. */
const TTL_MS = 6 * 60 * 60 * 1000
const HEADERS = {
  // api.nasdaq.com answers a bare client with a hang or 403; these two are what
  // the live probes on 2026-12-12 sent and got 200 with.
  "User-Agent": "Mozilla/5.0 (compatible; 2560-app)",
  "Accept": "application/json",
}

const DATE_RE = /\bto report earnings on\s+(\d{2})\/(\d{2})\/(\d{4})\b/
const EXPECTED_RE = /\bis expected\*? to report earnings\b/i

/** Pure: pull the next report date out of the endpoint's JSON. null when absent or unreadable. */
export function parseNextEarnings(json: unknown): NextEarnings | null {
  const text = (json as { data?: { reportText?: unknown } } | null)?.data?.reportText
  if (typeof text !== "string") return null
  const m = DATE_RE.exec(text)
  if (!m) return null
  const [, mm, dd, yyyy] = m
  const date = `${yyyy}-${mm}-${dd}`
  // Reject impossible dates (02/30) rather than letting Date roll them over.
  const parsed = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return null
  const session = /before market open/i.test(text) ? "pre"
    : /after market close/i.test(text) ? "post"
    : null
  return { date, projected: !EXPECTED_RE.test(text), session }
}

/** Today's date in New York — the calendar the report date is written in. */
export function usEasternDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now)
}

/**
 * Pure: the notification line, or null when there is nothing honest to say
 * (the date has already passed — a stale projection is worse than no line).
 */
export function earningsLine(next: NextEarnings, today: string): string | null {
  const days = Math.round((Date.parse(`${next.date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)
  if (!Number.isFinite(days) || days < 0) return null

  const [, mm, dd] = next.date.split("-")
  const session = next.session === "pre" ? " 盤前" : next.session === "post" ? " 盤後" : ""
  const projectedNote = next.projected ? "，依歷史推算" : ""

  // The US scan runs after the close, so on report day a before-open report is
  // already out and an after-close one is landing — "下次" (next) would be wrong.
  if (days === 0) {
    return `⚠️ 預估今天公布財報（${mm}/${dd}${session}${projectedNote}）— 走勢可能由財報主導`
  }

  const head = `預估下次財報 ${mm}/${dd}${session}（${days} 天後${projectedNote}）`

  return days <= WINDOW_CAL_DAYS.d20
    ? `⚠️ ${head}— 20 個交易日內有財報，走勢可能由財報主導`
    : `📅 ${head}`
}

const memo = new Map<string, { at: number; value: Promise<NextEarnings | null> }>()

/** Test hook. */
export function _resetEarningsMemo(): void {
  memo.clear()
}

/**
 * Next earnings for `symbol`, or null. Never throws.
 *
 * Concurrent callers share one in-flight request (several users watching the
 * same symbol get their crosses in parallel). A definitive answer — a parsed
 * date, or a 200 that says there is none — is kept for TTL_MS; a failure is
 * dropped so the next caller tries again instead of inheriting it.
 */
export function fetchNextEarnings(symbol: string): Promise<NextEarnings | null> {
  const key = symbol.toUpperCase()
  const hit = memo.get(key)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value

  const value = (async (): Promise<NextEarnings | null> => {
    try {
      const res = await fetchWithRetry(`${ENDPOINT}/${encodeURIComponent(key)}/earnings-date`, {
        attempts: 1, timeoutMs: TIMEOUT_MS, headers: HEADERS,
      })
      if (!res.ok) {
        console.warn(`[earnings] ${key}: HTTP ${res.status}`)
        memo.delete(key)
        return null
      }
      return parseNextEarnings(await res.json())
    } catch (err) {
      console.warn(`[earnings] ${key}: ${err instanceof Error ? err.message : String(err)}`)
      memo.delete(key)
      return null
    }
  })()

  memo.set(key, { at: Date.now(), value })
  return value
}
