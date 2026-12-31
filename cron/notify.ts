import { clampMessage, LINE_TEXT_LIMIT, TELEGRAM_TEXT_LIMIT } from "../src/utils/message.js"
import {
  PushError, UncertainDeliveryError, neverConnected,
  isAddressable, isPermanentDeliveryFailure, deactivateRecipient, maskRecipient,
} from "../src/utils/delivery.js"
import type { Platform } from "@prisma/client"

// Re-exported so existing importers (and tests) keep their entry point while
// the implementation lives in src/utils/message.ts, shared with the bot reply
// path in src/webhooks/telegram.ts.
export { clampMessage }

export type DeliveryOutcome = "sent" | "deactivated"

/**
 * Send one notification, and deal with a recipient who can never receive again.
 *
 * The three crons all had the same shape — `try { push } catch { count++ }` —
 * which was right for a transient fault and wrong for a permanent one: a user
 * who blocked the bot would fail the run every single day, turning the dead-man
 * alert into noise (the first morning digest under v1.7.0's new reporting hit
 * exactly that, failed=2 of 6, and both were permanent).
 *
 * Returns "deactivated" when the recipient was switched off; THROWS on a
 * transient failure, which is what should still make a run go red.
 */
export async function deliver(
  platform: Platform,
  userId: string,
  message: string,
  /** UUID. LINE delivers one message per key for 24 hours, so a retry is safe. */
  retryKey?: string,
): Promise<DeliveryOutcome> {
  // Decided from the id's shape, before any request: `dev-user` — the identity
  // the `Bearer dev` backdoor hands out — is not a LINE user id at all, and
  // sending to it can only ever produce a 400.
  if (!isAddressable(platform, userId)) {
    await deactivateRecipient(userId, platform, `not a valid ${platform} recipient id`)
    return "deactivated"
  }

  try {
    if (platform === "line") await pushLine(userId, message, retryKey)
    else await pushTelegram(userId, message)
    return "sent"
  } catch (err) {
    if (isPermanentDeliveryFailure(err)) {
      await deactivateRecipient(userId, platform, (err as PushError).message.slice(0, 120))
      return "deactivated"
    }
    throw err
  }
}

export { maskRecipient }

/**
 * One HTTP request, sorted into: answered, certainly not sent (rethrown as is),
 * or unknown. A 5xx counts as unknown: both platforms may have acted on it.
 */
async function send(platform: Platform, label: string, url: string, init: RequestInit): Promise<Response> {
  let res: Response
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) })
  } catch (err) {
    if (neverConnected(err)) throw err
    throw new UncertainDeliveryError(`${label} push: no answer (${(err as Error).name})`, platform, { cause: err })
  }
  if (res.status >= 500) throw new UncertainDeliveryError(`${label} push failed: ${res.status}`, platform)
  return res
}

const PUSH_TIMEOUT_MS = 10_000
const LINE_RETRY_GAP_MS = 1_000

/**
 * With a retry key, an unanswered push is repeated once with the same body. LINE
 * answers 409 if it had accepted the first one, which counts as delivered.
 * https://developers.line.biz/en/docs/messaging-api/retrying-api-request/
 */
export async function pushLine(userId: string, message: string, retryKey?: string): Promise<void> {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN
  if (!token) throw new Error("LINE_CHANNEL_ACCESS_TOKEN not set")

  const attempt = () => send("line", "LINE", "https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
      ...(retryKey ? { "X-Line-Retry-Key": retryKey } : {}),
    },
    body: JSON.stringify({
      to: userId,
      messages: [{ type: "text", text: clampMessage(message, LINE_TEXT_LIMIT) }],
    }),
  })

  let res: Response
  try {
    res = await attempt()
  } catch (err) {
    if (!retryKey || !(err instanceof UncertainDeliveryError)) throw err
    await new Promise(r => setTimeout(r, LINE_RETRY_GAP_MS))
    try {
      res = await attempt()
    } catch (second) {
      // Even "could not connect" now: the FIRST request may still have arrived.
      throw second instanceof UncertainDeliveryError ? second : err
    }
  }

  if (retryKey && res.status === 409) return
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    // PushError carries the status, so classification never has to parse a
    // message. Note a LINE 401/403 means OUR token is wrong, not that the
    // recipient is gone — see src/utils/delivery.ts for why that distinction
    // has to survive.
    throw new PushError(`LINE push failed: ${res.status} ${body}`, "line", res.status)
  }
}

/**
 * Push a plain-text message to Telegram.
 *
 * NO `parse_mode`. Every notification body assembled by cron/scan.ts and
 * cron/morning-summary.ts contains free-form LLM text (`notifyInsight`,
 * `morningInsight`) and a user-chosen `label`, none of it escaped. Measured
 * against the live Bot API on 2026-09-07, `parse_mode: "HTML"` rejects a body
 * containing a bare `<`:
 *   400 Bad Request: can't parse entities: Unsupported start tag "50"
 * — before the chat is even resolved. An AI writing 「RSI<50 動能轉弱」 is
 * completely ordinary phrasing, and the resulting throw was swallowed by
 * runScan's Promise.allSettled: the cross notification vanished while the
 * workflow stayed green. These messages contain no markup, so plain text
 * loses nothing and cannot fail this way.
 */
export async function pushTelegram(chatId: string, message: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN not set")

  const res = await send("telegram", "Telegram", `https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: clampMessage(message, TELEGRAM_TEXT_LIMIT) }),
  })

  if (!res.ok) {
    const body = await res.text().catch(() => "")
    // 403 here means blocked / kicked / account deactivated — always about this
    // one chat, and the only status `isPermanentDeliveryFailure` acts on.
    throw new PushError(`Telegram push failed: ${res.status} ${body}`, "telegram", res.status)
  }
}
