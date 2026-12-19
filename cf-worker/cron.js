// Cron Trigger dispatch for the 2560 front Worker (imported by worker.js).
//
// Kept out of worker.js on purpose: workerd treats every named export of the
// MAIN module as an entrypoint and refuses to start if one is not a function or
// handler (seen 2026-12-12 under `wrangler dev`: "Incorrect type for map entry
// 'ALERT_TIMEOUT_MS'"). Exporting these constants from worker.js would take the
// whole front door, LINE/Telegram webhooks included, down at deploy.
//
// Why: GitHub Actions schedules ran 5–17.5 h late in 12-05..12-12 (the US
// pre-open reminder landed after the close), and GitHub disables schedules in a
// public repo after 60 days without activity. One Cloudflare trigger,
// `*/30 * * * *`, replaces the seven schedules; each firing looks up its own
// UTC slot below.
//
// CRON_MODE: only the exact string "live" calls the backends. Anything else,
// unset included, is "shadow": one log line per firing (scheduled time, lag,
// jobs) and nothing else, so lag and any duplicate firing can be measured
// before going live. Never run live while the GitHub schedules still fire: the
// morning summary has no dedupe and would be sent twice.
//
// Parity with the workflows it replaces: same /health wake-up (4 × 30 s, 20 s
// apart, then proceed regardless), same timeouts, and failure = transport error,
// non-2xx, non-JSON, or `ok !== true` → alert to the same Telegram chat.
// One deliberate difference: scans retry once (GitHub: twice) so the worst case
// stays under the 15-minute cron wall limit — see cronWorstCaseMs().

/** Each hand-run workflow (.github/workflows/*.yml) names its slot here; tests/cf-worker-cron.test.ts fails on drift. */
export const CRON_SLOTS = [
  { at: "00:00", days: "daily",    job: "morning-summary", path: "/internal/morning-summary",         timeoutMs: 240_000, retries: 0 },
  { at: "00:30", days: "daily",    job: "remind",          path: "/internal/remind?market=tw,crypto", timeoutMs: 60_000,  retries: 0 },
  { at: "01:00", days: "daily",    job: "scan-crypto",     path: "/internal/scan?market=crypto",      timeoutMs: 240_000, retries: 1 },
  { at: "06:00", days: "weekdays", job: "scan-tw",         path: "/internal/scan?market=tw",          timeoutMs: 240_000, retries: 1 },
  { at: "10:00", days: "daily",    job: "outcome",         path: "/internal/outcome",                 timeoutMs: 240_000, retries: 0 },
  { at: "12:30", days: "weekdays", job: "remind-us",       path: "/internal/remind?market=us",        timeoutMs: 60_000,  retries: 0 },
  { at: "22:00", days: "weekdays", job: "scan-us",         path: "/internal/scan?market=us",          timeoutMs: 240_000, retries: 1 },
]

export const WAKE_TRIES = 4
export const WAKE_TIMEOUT_MS = 30_000
export const WAKE_GAP_MS = 20_000
export const RETRY_GAP_MS = 20_000
export const ALERT_TIMEOUT_MS = 10_000
export const CRON_WALL_LIMIT_MS = 15 * 60_000

/** Upper bound on one slot's wall time; must stay under CRON_WALL_LIMIT_MS. */
export function cronWorstCaseMs(slot) {
  const wake = WAKE_TRIES * WAKE_TIMEOUT_MS + (WAKE_TRIES - 1) * WAKE_GAP_MS
  const main = (slot.retries + 1) * slot.timeoutMs + slot.retries * RETRY_GAP_MS
  return wake + main + GH_DISPATCH_TIMEOUT_MS + ALERT_TIMEOUT_MS
}

/**
 * Slots due at a trigger's SCHEDULED time (not the time it actually fired, so a
 * late firing still runs the right job). Weekdays are UTC Mon–Fri, as in the
 * workflows' `1-5`.
 */
export function slotsFor(scheduledTime) {
  const d = new Date(scheduledTime)
  const at = `${String(d.getUTCHours()).padStart(2, "0")}:${d.getUTCMinutes() < 30 ? "00" : "30"}`
  const day = d.getUTCDay()
  const weekday = day >= 1 && day <= 5
  return CRON_SLOTS.filter(s => s.at === at && (s.days === "daily" || weekday))
}

export function cronMode(env) {
  return env.CRON_MODE === "live" ? "live" : "shadow"
}

const realSleep = ms => new Promise(r => setTimeout(r, ms))

// The host is replaced by the front door's retarget(); jobs go through the
// Worker's own fetch handler (`frontDoor`) so they get the same primary →
// standby failover as every other request.
const CRON_ORIGIN = "https://cron.invalid"

/** Runs one slot. Never throws; resolves to { ok, reason?, detail?, attempts }. */
export async function runJob(slot, env, frontDoor, sleep = realSleep) {
  if (!env.INTERNAL_SECRET) return { ok: false, reason: "INTERNAL_SECRET is not set on the Worker", attempts: 0 }

  for (let i = 1; i <= WAKE_TRIES; i++) {
    try {
      const r = await frontDoor(new Request(CRON_ORIGIN + "/health", { signal: AbortSignal.timeout(WAKE_TIMEOUT_MS) }))
      await r.body?.cancel()
      if (r.ok) break
    } catch { /* still waking */ }
    if (i < WAKE_TRIES) await sleep(WAKE_GAP_MS)
  }

  let outcome = { ok: false, reason: "not attempted" }
  let attempts = 0
  for (let attempt = 0; attempt <= slot.retries; attempt++) {
    if (attempt > 0) await sleep(RETRY_GAP_MS)
    attempts++
    try {
      const res = await frontDoor(new Request(CRON_ORIGIN + slot.path, {
        method: "POST",
        headers: { "x-internal-secret": env.INTERNAL_SECRET },
        signal: AbortSignal.timeout(slot.timeoutMs),
      }))
      const text = await res.text()
      if (!res.ok) { outcome = { ok: false, reason: `HTTP ${res.status}`, detail: text.slice(0, 200) }; continue }
      let body
      try { body = JSON.parse(text) } catch {
        outcome = { ok: false, reason: "200 but not JSON", detail: text.slice(0, 200) }
        break // the call went through; replaying could run the job twice
      }
      outcome = body && body.ok === true
        ? { ok: true }
        : { ok: false, reason: "backend reported ok !== true", detail: JSON.stringify(body).slice(0, 200) }
      break // a completed call is never replayed, success or not
    } catch (err) {
      outcome = { ok: false, reason: `no response (${(err && err.name) || "error"})` }
    }
  }
  return { ...outcome, attempts }
}

// 429 fallback (2026-12-19). Render's edge answered the Worker with a 429 challenge
// on 2026-12-16 and 12-18 at 22:00Z, both backends at once. Every Worker reaches
// another Cloudflare zone from one shared IP (Cloudflare docs: 2a06:98c0:3600::103),
// so the job is handed to its GitHub workflow with via=primary, whose runner calls
// Render directly. Only a 429: the app never answers 429, so the job did not run
// and running it elsewhere cannot run it twice. A timeout or 5xx may have run it.
export const GH_REPO = "schienbiz/2560-app"
export const GH_DISPATCH_TIMEOUT_MS = 10_000

export function isEdgeBlocked(outcome) {
  return !outcome.ok && outcome.reason === "HTTP 429"
}

/** Dispatches the slot's workflow (file = `${slot.job}.yml`). Never throws. */
export async function dispatchToGitHub(env, slot) {
  if (!env.GH_DISPATCH_TOKEN) return { dispatched: false, reason: "GH_DISPATCH_TOKEN is not set" }
  try {
    const res = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/${slot.job}.yml/dispatches`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "two560-cron", // GitHub's API rejects requests without one
        "content-type": "application/json",
      },
      body: JSON.stringify({ ref: "main", inputs: { via: "primary" } }),
      signal: AbortSignal.timeout(GH_DISPATCH_TIMEOUT_MS),
    })
    if (res.status === 204) return { dispatched: true }
    return { dispatched: false, reason: `GitHub ${res.status}: ${(await res.text()).slice(0, 120)}` }
  } catch (err) {
    return { dispatched: false, reason: `GitHub: no response (${(err && err.name) || "error"})` }
  }
}

async function sendAlert(env, slot, outcome, handoff) {
  const text = handoff && handoff.dispatched
    ? `🟡 2560 ${slot.job}：Render 前端擋了 Cloudflare（${outcome.reason}），已改由 GitHub 直連 Render 補跑；它失敗會另外發 🔴。`
    : `🔴 2560 ${slot.job} 失敗（CF cron）— ${outcome.reason}${outcome.detail ? `\n${outcome.detail}` : ""}` +
      (handoff ? `\nGitHub 補跑也沒送出：${handoff.reason}` : "")
  if (!env.HEALTH_CHECK_BOT_TOKEN || !env.HEALTH_CHECK_CHAT_ID) {
    console.error(JSON.stringify({ cron: "alert-unsent", reason: "HEALTH_CHECK_* not set", text }))
    return
  }
  try {
    await fetch(`https://api.telegram.org/bot${env.HEALTH_CHECK_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.HEALTH_CHECK_CHAT_ID, text }),
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    })
  } catch (err) {
    console.error(JSON.stringify({ cron: "alert-failed", job: slot.job, error: String(err) }))
  }
}

/** Body of the Worker's `scheduled` handler. frontDoor(request) = the Worker's own fetch. */
export async function runScheduled(controller, env, frontDoor, sleep = realSleep) {
  const mode = cronMode(env)
  const slots = slotsFor(controller.scheduledTime)
  console.log(JSON.stringify({
    cron: mode,
    scheduledTime: new Date(controller.scheduledTime).toISOString(),
    lagMs: Date.now() - controller.scheduledTime,
    jobs: slots.map(s => s.job),
  }))
  if (mode !== "live") return
  for (const slot of slots) {
    const outcome = await runJob(slot, env, frontDoor, sleep)
    console.log(JSON.stringify({ cron: "result", job: slot.job, ...outcome }))
    if (outcome.ok) continue
    const handoff = isEdgeBlocked(outcome) ? await dispatchToGitHub(env, slot) : undefined
    if (handoff) console.log(JSON.stringify({ cron: "handoff", job: slot.job, ...handoff }))
    await sendAlert(env, slot, outcome, handoff)
  }
}
