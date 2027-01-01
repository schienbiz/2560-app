/**
 * Per-user notification idempotency.
 *
 * The scan used to dedup by asking SignalHistory "has this (symbol, date,
 * signal) been recorded?" — a GLOBAL question standing in for a per-user one.
 * With one user it looks identical; with two it means the first alert processed
 * writes the row and everyone else is skipped. Production has BTCUSDT watched
 * by two distinct users on LINE and two on Telegram, so the only thing keeping
 * all four notified is that every alert runs concurrently and reads before the
 * first write. Nothing enforces that: connection-pool queueing, a future
 * batching change, or a partial re-run flips it to "one person is told, the
 * rest silently are not", with no error anywhere.
 *
 * Claim-then-send, not check-then-send. `claimNotification` INSERTs the
 * idempotency key and lets the unique constraint arbitrate, so two concurrent
 * senders cannot both win.
 *
 * A claim is PENDING until the platform has answered. The row alone used to mean
 * "sent", so a process killed between the insert and the push silenced that
 * alert for good. Now:
 *   pending_since NULL        settled: delivered, never send again
 *   pending_since recent      someone is sending it right now
 *   pending_since older than  that sender died, or never heard back. The next
 *     CLAIM_LEASE_MS          run takes the claim over and tries again
 */

import { db } from "../db.js"
import type { Platform, SignalType } from "@prisma/client"

export interface NotificationKey {
  userId:     string
  platform:   Platform
  symbol:     string
  signalDate: Date
  signal:     SignalType
}

/** Postgres unique-violation, surfaced by Prisma as P2002. */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002"
}

/**
 * How long a sender may hold a claim before it is presumed dead. Must exceed the
 * longest push in cron/notify.ts (LINE: two 10s attempts and a 1s pause). A run
 * that meets a live claim waits it out, so keep it short.
 */
export const CLAIM_LEASE_MS = 30_000

/**
 * `since` is the pending_since this claim wrote, and so the proof of holding it:
 * a takeover writes a new one. A sender that stalled past its lease must not
 * release or reopen what now belongs to the run that took over.
 */
export type Claim = { since: Date } & (
  | { kind: "new" }
  /** An earlier attempt began at `firstTriedAt` and nobody knows how it ended. */
  | { kind: "retry"; firstTriedAt: Date }
)

const uniqueKey = (key: NotificationKey) => ({
  user_id:     key.userId,
  platform:    key.platform,
  symbol:      key.symbol,
  signal:      key.signal,
  signal_date: key.signalDate,
})

/**
 * Where a notification stands: "open" (nobody has it), "settled" (delivered), or
 * the milliseconds until its current sender is presumed dead. The claim decides;
 * this only saves composing (an AI call) for alerts already sent.
 */
export async function notificationState(key: NotificationKey): Promise<"open" | "settled" | number> {
  const row = await db.signalNotification.findFirst({ where: uniqueKey(key), select: { pending_since: true } })
  if (!row) return "open"
  if (!row.pending_since) return "settled"
  const left = row.pending_since.getTime() + CLAIM_LEASE_MS - Date.now()
  return left > 0 ? left : "open"
}

/**
 * Reserve the right to send. Null when it is settled or another sender has it.
 * The takeover is one conditional UPDATE, so two runs cannot both win it.
 */
export async function claimNotification(key: NotificationKey): Promise<Claim | null> {
  const created = new Date()
  try {
    await db.signalNotification.create({ data: { ...uniqueKey(key), pending_since: created } })
    return { kind: "new", since: created }
  } catch (err) {
    if (!isUniqueViolation(err)) throw err
  }
  const since = new Date()
  const taken = await db.signalNotification.updateMany({
    where: { ...uniqueKey(key), pending_since: { lte: new Date(since.getTime() - CLAIM_LEASE_MS) } },
    data:  { pending_since: since },
  })
  if (taken.count === 0) return null
  const row = await db.signalNotification.findFirst({ where: uniqueKey(key), select: { sent_at: true } })
  return { kind: "retry", since, firstTriedAt: row?.sent_at ?? new Date(0) }
}

/**
 * The platform accepted it. Tried three times: if this write is lost the alert
 * goes out again. Never throws, because the user already has the message. For the
 * same reason it needs no proof of holding the claim: delivered is delivered.
 */
export async function confirmNotification(key: NotificationKey): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.signalNotification.updateMany({ where: uniqueKey(key), data: { pending_since: null } })
      return
    } catch (err) {
      if (attempt === 3) { console.error("  ⚠ sent, but could not record it; it may go out again:", err); return }
      await new Promise(r => setTimeout(r, 500 * attempt))
    }
  }
}

/** No answer from the platform: open the claim to the very next run. Never throws. */
export async function markUnconfirmed(key: NotificationKey, claim: Claim): Promise<void> {
  await db.signalNotification.updateMany({ where: { ...uniqueKey(key), pending_since: claim.since }, data: { pending_since: new Date(0) } })
    .catch(err => console.error("  ⚠ could not mark a send as unconfirmed; its claim will expire instead:", err))
}

/**
 * Give the claim back after a send that certainly did not happen.
 * Never throws: if this fails the claim simply expires, and the next run retries.
 */
export async function releaseNotification(key: NotificationKey, claim: Claim): Promise<void> {
  await db.signalNotification.deleteMany({ where: { ...uniqueKey(key), pending_since: claim.since } })
    .catch(err => console.error("  ⚠ could not release notification claim:", err))
}
