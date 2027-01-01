/**
 * Send one signal notification at most once, without losing it.
 *
 * The message is composed BEFORE anything is recorded. Composing is the slow part
 * (AI, earnings, deep history), so a process killed there leaves no trace and the
 * next run simply does it again. Only the push itself sits inside the claim.
 *
 * What a run that was cut off mid-push means for the next one:
 *   LINE      same retry key, so LINE refuses it if the first got through
 *   Telegram  has no such key and no way to look a message up. Missing a signal is
 *             worse than seeing it twice, so it is sent again and says so
 */

import { createHash } from "node:crypto"
import { deliver } from "./notify.js"
import { UncertainDeliveryError } from "../src/utils/delivery.js"
import {
  CLAIM_LEASE_MS, notificationState, claimNotification, confirmNotification, markUnconfirmed, releaseNotification,
} from "../src/utils/notify-dedup.js"
import type { NotificationKey, Claim } from "../src/utils/notify-dedup.js"

export const MAYBE_DUPLICATE = "🔁 上次送出後沒收到平台回應，補送一次（可能重複）"

/** LINE honours a key for 24h. An hour is kept in hand for clock differences. */
const LINE_KEY_VALID_MS = 23 * 3600_000

/**
 * Longest a run waits for other senders: one dead holder, then one dead taker. The
 * spare second keeps the limit from landing on the moment the second lease ends.
 */
const MAX_WAIT_MS = 2 * CLAIM_LEASE_MS + 1_000

/** Same notification → same UUID, on any instance and after any restart. */
export function retryKeyFor(...parts: string[]): string {
  const h = createHash("sha256").update(JSON.stringify(parts)).digest("hex")
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

function mayBeDuplicate(claim: Claim, platform: NotificationKey["platform"]): boolean {
  if (claim.kind === "new") return false
  return platform !== "line" || Date.now() - claim.firstTriedAt.getTime() > LINE_KEY_VALID_MS
}

/**
 * "skipped" = already delivered, or another run is delivering it.
 *
 * A claim someone else holds is waited out (at most MAX_WAIT_MS) rather than
 * skipped: the scheduler retries a dead scan after 20 seconds, and that retry is
 * the only later run that looks at the same bar for 接近/離開進場區.
 */
export async function sendOnce(
  key: NotificationKey,
  compose: () => Promise<string> | string,
): Promise<"sent" | "deactivated" | "skipped"> {
  // Asked again after every wait: a timer can fire a millisecond early, and one
  // look at that moment would read "still being sent" and drop the alert.
  const giveUpAt = Date.now() + MAX_WAIT_MS
  let state = await notificationState(key)
  while (typeof state === "number" && Date.now() < giveUpAt) {
    const left = state
    await new Promise(r => setTimeout(r, left))
    state = await notificationState(key)
  }
  if (state !== "open") return "skipped"
  const message = await compose()

  const claim = await claimNotification(key)
  if (!claim) return "skipped"
  const text = mayBeDuplicate(claim, key.platform) ? `${MAYBE_DUPLICATE}\n${message}` : message
  const retryKey = retryKeyFor(key.userId, key.platform, key.symbol, key.signal, key.signalDate.toISOString())

  let outcome: "sent" | "deactivated"
  try {
    outcome = await deliver(key.platform, key.userId, text, retryKey)
  } catch (err) {
    // An earlier attempt that may have arrived stays "unknown" even when this one
    // certainly failed; forgetting it would drop the warning from the next try.
    if (err instanceof UncertainDeliveryError || claim.kind === "retry") await markUnconfirmed(key, claim)
    else await releaseNotification(key, claim)
    throw err
  }
  if (outcome === "sent") await confirmNotification(key)
  else await releaseNotification(key, claim)
  return outcome
}
