/**
 * Shared AI service — multi-model provider chain.
 *
 * Sequential fallback (chat):    Groq gpt-oss → Groq Qwen3 → Workers AI Gemma
 * Parallel gather (multiChat):   the same three, one answer per distinct model
 * (The registry in getProviders() is the source of truth; this line is a summary.)
 *
 * Set any combination in .env; at least one key must be present.
 * Each provider is tried in order; the first successful response wins.
 *
 * Two entry points:
 *   analyzeChart(data, question?) → structured multi-point price action analysis
 *   chatWithContext(question, ctx) → general bot chat with user's data
 */

import type { ChartData } from "../engine/types.js"
import { computeStructure } from "../engine/structure.js"
import { getMarket } from "../utils/strong-death.js"

// Models checked against the live APIs on 2026-09-02. Every id here was dead
// before that: llama-4-scout 404 and qwen3-32b 404 on Groq, Cerebras 402 on the
// key, NVIDIA's llama-3.3-70b 410 (EOL 2026-08-26), and BOTH OpenRouter models —
// kimi-k2.6:free and deepseek-r1:free — 404 with "unavailable for free".
//
//
// Re-checked 2026-10-14: NVIDIA's openai/gpt-oss-120b went 410 (EOL 2026-09-03,
// the day after the list above was fixed) and minimax-m3:free went 404, leaving
// both Groq models as the only working voices — one key, one outage away from
// no AI at all. Measured replacements at the real 15s budget, 3–8 calls each:
// nemotron-3-super with thinking off 3/3 at ~2s in Traditional Chinese;
// glm-5.3-flash 0/11 (empty or timeout, thinking on or off); deepseek-v4.1-flash
// 37–59s; kimi-k2.6 and mistral-large are listed by /v1/models but 404.
//
// `params` is per MODEL, not per provider: qwen3.x needs reasoning_effort 'none'
// or it returns its <think> block as the answer, while gpt-oss rejects 'none'
// with a 400 and wants low|medium|high. Gemma 4 spends the budget on thinking
// and returns empty content unless thinking is switched off.
//
// 2026-12-19: NVIDIA and OpenRouter removed. nemotron-3-super answered 410 (EOL),
// and the NVIDIA API Trial Terms (§3.3(iv)) let NVIDIA use prompts and outputs to
// improve its AI models (§1.2: trial use only, not production) — against the
// owner's rule of no free tier that trains on our data (2026-09-12). OpenRouter's
// gemma-4-31b-it:free is served only through Google AI Studio's unpaid tier.
// Replaced by Cloudflare Workers AI, which does not train on customer content:
// a third architecture next to Groq's two, on its own key and rate limit.

const GROQ_URL       = "https://api.groq.com/openai/v1/chat/completions"
const GROQ_MODEL     = "openai/gpt-oss-120b"
const GROQ_QWEN_MODEL = "qwen/qwen3.8-27b"

// Cerebras removed 2026-09-02 — every key on that account answers 402.

// OpenAI-compatible endpoint; needs the account id in the path.
const workersAiUrl = () =>
  `https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/ai/v1/chat/completions`
const WORKERS_AI_MODEL = "@cf/google/gemma-4-26b-a4b-it"

const REASONING_LOW  = { reasoning_effort: "low" } as const
const REASONING_NONE = { reasoning_effort: "none" } as const
const THINKING_OFF   = { chat_template_kwargs: { enable_thinking: false } } as const

// Per-call wait before giving up on a provider. Groq answers in 1–3 s, so 15 s
// is generous. Workers AI Gemma, measured 2026-12-19 with the real system prompt
// and max_tokens 1000 (thinking off): 15.8 / 9.3 / 10.4 s for ~500–630 tokens —
// one of three would have been cut off at 15 s, and it is the last fallback.
export const DEFAULT_TIMEOUT_MS    = 15_000
export const WORKERS_AI_TIMEOUT_MS = 30_000

const SYSTEM = `你是 2560戰法的交易助理。2560戰法是一套以 MA25（25日均線）和 MA60（60日均線）交叉為核心的趨勢策略：
- 黃金交叉（MA25 由下往上穿越 MA60）= 買入訊號
- 死亡交叉（MA25 由上往下穿越 MA60）= 賣出訊號
- 理想進場區：MA25 附近（±1%），趨勢剛確立時的低風險區域
- 策略停損 / 偏向失效：收盤跌破 MA60

回覆使用繁體中文，語氣直接、具體。`

// ─── Circuit breaker — 60s cooldown on 429, 24h on 402 ──────────────────────

const _cooldown: Record<string, number> = {}

function circuitIsOpen(label: string): boolean {
  const until = _cooldown[label]
  if (!until || Date.now() >= until) { delete _cooldown[label]; return false }
  return true
}

function circuitTrip(label: string, ms = 60_000) {
  _cooldown[label] = Date.now() + ms
  const until = new Date(_cooldown[label]).toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei" })
  console.warn(`[ai] ${label} rate-limited — cooldown ${ms / 1000}s, resumes ${until} Taipei`)
}

// ─── Single provider call (OpenAI-compatible) ─────────────────────────────────

async function callProvider(
  label:        string,
  url:          string,
  key:          string,
  model:        string,
  userMsg:      string,
  maxTokens:    number = 500,
  extraHeaders?: Record<string, string>,
  params?:      Record<string, unknown>,
  timeoutMs:    number = DEFAULT_TIMEOUT_MS
): Promise<string> {
  if (circuitIsOpen(label)) throw new Error(`[${label}] circuit open`)

  const controller = new AbortController()
  const timeout    = setTimeout(() => controller.abort(), timeoutMs)

  const res = await fetch(url, {
    method:  "POST",
    signal:  controller.signal,
    headers: {
      "Content-Type":  "application/json",
      "Authorization": `Bearer ${key}`,
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      ...params,
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user",   content: userMsg },
      ],
    }),
  })
  clearTimeout(timeout)

  if (!res.ok) {
    if (res.status === 429) circuitTrip(label)
    if (res.status === 402) circuitTrip(label, 24 * 60 * 60 * 1000)
    // 404/410 = the model id is gone (NVIDIA's EOL answers 410, OpenRouter's
    // "no longer free" 404). Retrying it is a wasted round-trip on every call
    // in front of the providers that work; a restart re-checks it.
    if (res.status === 404 || res.status === 410) circuitTrip(label, 24 * 60 * 60 * 1000)
    const err = await res.text()
    throw new Error(`[${label}] error ${res.status}: ${err.slice(0, 120)}`)
  }

  const data = await res.json() as {
    choices: { message: { content: string | null }; finish_reason?: string }[]
  }
  const text = data.choices[0]?.message?.content?.trim()
  if (!text) {
    // This used to return the literal string 無法生成回覆。 as a SUCCESS, so the
    // sequential chain stopped here and the user was shown "cannot generate a
    // reply" while three working providers went untried. On a reasoning model an
    // empty `content` is the ordinary shape when the budget goes to thinking, so
    // it has to be a failure the chain can fall through.
    throw new Error(`[${label}] empty content (finish_reason=${data.choices[0]?.finish_reason})`)
  }
  return text
}

// ─── Provider registry ────────────────────────────────────────────────────────

interface Provider {
  label:        string
  url:          string
  model:        string
  key:          () => string | undefined
  gatherOnly?:  boolean  // if true: only used in multiChat (parallel), skipped in chat (sequential)
  extraHeaders?: Record<string, string>
  params?:      Record<string, unknown>  // per-MODEL body fields, e.g. reasoning_effort
  timeoutMs?:   number                   // default DEFAULT_TIMEOUT_MS
}

function getProviders(): Provider[] {
  return [
    {
      label: "Groq", url: GROQ_URL, model: GROQ_MODEL,
      key: () => process.env.GROQ_API_KEY,
      params: REASONING_LOW,
    },
    {
      // Different architecture on the same host — the point of multiChat is
      // cross-validation, and two answers from the same model are not two
      // opinions. Shares GROQ_API_KEY, so it also shares that key's rate limit.
      label: "Qwen3", url: GROQ_URL, model: GROQ_QWEN_MODEL,
      key: () => process.env.GROQ_API_KEY,
      params: REASONING_NONE,
    },
    {
      label: "WorkersAI", url: workersAiUrl(), model: WORKERS_AI_MODEL,
      // Both are needed: the token alone would call /accounts/undefined/… .
      key: () => (process.env.CF_ACCOUNT_ID ? process.env.CF_AI_TOKEN : undefined),
      params: THINKING_OFF,
      timeoutMs: WORKERS_AI_TIMEOUT_MS,
    },
  ].filter(p => !!p.key())
}

/**
 * Is at least one AI provider actually usable?
 *
 * Derived from the SAME registry the calls use, so it cannot drift from it.
 * The four call sites that gate on "do we have AI" each hard-coded their own
 * env-var list, and each list was already wrong: three still admitted
 * `CEREBRAS_API_KEY` (that provider was removed on 2026-09-02 — every key on
 * the account answers 402), so a Cerebras-only config passed the gate and then
 * failed on every call; and the LINE webhook demanded GROQ_API_KEY
 * specifically, so an OpenRouter-only deployment silently had no LINE bot.
 */
export function hasAnyProviderKey(): boolean {
  return getProviders().length > 0
}

// ─── Chat: sequential fallback in getProviders() order ───────────────────────
// Used for latency-sensitive calls (push notifications, sentiment scoring).

export async function chat(userMsg: string): Promise<string> {
  const providers = getProviders().filter(p => !p.gatherOnly)
  if (providers.length === 0) throw new Error("未設定 AI API 金鑰（NVIDIA_API_KEY / GROQ_API_KEY / OPENROUTER_API_KEY）")

  for (const p of providers) {
    try {
      return await callProvider(p.label, p.url, p.key()!, p.model, userMsg, 500, p.extraHeaders, p.params, p.timeoutMs)
    } catch (err) {
      console.warn(`[ai] ${p.label} failed:`, (err as Error).message)
    }
  }
  throw new Error("[ai] 所有 AI 服務均失敗")
}

// ─── Multi-model synthesis: all providers in parallel → cross-validate ───────
// Used for on-demand analysis (analyzeChart, chatWithContext).
// 13s gather window: take whatever responded within 13s; don't wait for stragglers.
// Gracefully degrades to single-model when only one key is configured.

const GATHER_MS = 13_000

export async function multiChat(userMsg: string, maxTokens = 1000): Promise<string> {
  // Cross-validation only means something if the drafts come from different
  // models. Groq and NVIDIA both serve openai/gpt-oss-120b, so without this the
  // synthesis would read two outputs of one model as two agreeing opinions and
  // report inflated consensus. Keep the first provider for each distinct model
  // (they are ordered fastest-first); the others stay available to chat()'s
  // sequential fallback and to the synthesis step.
  const seen = new Set<string>()
  const providers = getProviders().filter(p => !seen.has(p.model) && seen.add(p.model))
  if (providers.length === 0) throw new Error("未設定 AI API 金鑰")
  if (providers.length === 1) {
    return callProvider(providers[0].label, providers[0].url, providers[0].key()!, providers[0].model, userMsg, maxTokens, providers[0].extraHeaders, providers[0].params, providers[0].timeoutMs)
  }

  // Gather phase: each provider gets a capped token budget to respond quickly.
  // Synthesis then uses the full maxTokens budget to produce the final answer.
  const DRAFT_TOKENS = Math.min(maxTokens, 600)

  // Each provider pushes to ok the moment it responds — the gather window
  // captures whatever finishes within 13s without waiting for all to complete.
  const ok: { label: string; text: string }[] = []
  const tasks = providers.map(p =>
    callProvider(p.label, p.url, p.key()!, p.model, userMsg, DRAFT_TOKENS, p.extraHeaders, p.params, p.timeoutMs)
      .then(text => { ok.push({ label: p.label, text }) })
      .catch(err  => { console.warn(`[ai] ${p.label} failed:`, (err as Error).message) })
  )

  await Promise.race([
    Promise.allSettled(tasks),
    new Promise<void>(resolve => setTimeout(resolve, GATHER_MS)),
  ])
  // Nobody answered within the window: wait for the calls still running (each
  // ends at its own timeout) instead of failing. Without this, Groq failing fast
  // plus Gemma taking 13–16 s (measured 2026-12-19) made /api/ai/analyze answer
  // "all AI services failed" while Gemma was about to reply.
  if (ok.length === 0) await Promise.allSettled(tasks)

  console.log(`[ai] multi: ${ok.map(r => r.label).join("+")} responded`)

  if (ok.length === 0) throw new Error("[ai] 所有 AI 服務均失敗")
  if (ok.length === 1) return ok[0].text

  // Synthesis prompt: find consensus, flag divergences, produce a better answer
  const perspectives = ok.map(r => `【${r.label}】\n${r.text}`).join("\n\n---\n\n")

  const synthPrompt = `以下是 ${ok.length} 個 AI 模型對同一交易問題的獨立分析：

${perspectives}

---

任務：交叉比對以上分析，輸出一份更精準的最終版本。
規則：
1. 多數模型一致的判斷 → 直接採用為結論
2. 有分歧的判斷 → 選擇有具體數據支撐的一方，並在該點加上「⚠ 分析有分歧：」說明
3. 只輸出最終分析，不要重複列出各模型原文
4. 保持繁體中文、直接具體的風格，格式與原問題要求一致`

  try {
    // Prefer a non-gatherOnly provider for synthesis (gatherOnly = reasoning model, less suited)
    const synth = (
      providers.filter(p => !p.gatherOnly).find(p => ok.find(r => r.label === p.label))
      ?? providers.find(p => ok.find(r => r.label === p.label))
    )!
    const final = await callProvider(
      `${synth.label}(synthesis)`, synth.url, synth.key()!, synth.model, synthPrompt, maxTokens, synth.extraHeaders, synth.params, synth.timeoutMs
    )
    console.log(`[ai] synthesis via ${synth.label}`)
    return final
  } catch (err) {
    console.warn("[ai] synthesis failed, returning best single response:", (err as Error).message)
    return ok[0].text
  }
}

// ─── Format helpers ───────────────────────────────────────────────────────────

function fmt(n: number, decimals = 2): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
}

// Market-aware asset label for prompts. The old `stock ? "台股" : "加密貨幣"`
// branded every US stock as a Taiwan stock — the AI then analyzed AAPL in a
// TWSE context (漲跌停/台幣). Route through the same bucket logic the scan uses.
function assetLabel(assetType: string, symbol: string): string {
  const m = getMarket(assetType, symbol)
  return m === "tw" ? "台股" : m === "us" ? "美股" : "加密貨幣"
}

function pctDiff(a: number, b: number): string {
  const v = (a - b) / b * 100
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`
}

function phaseLabel(phase: string): string {
  switch (phase) {
    case "impulse_up":   return "趨勢推進（多方）"
    case "impulse_down": return "趨勢推進（空方）"
    case "correction":   return "回調修正"
    case "range":        return "盤整"
    default:             return phase
  }
}

// Returns direction arrow + 5-bar % change for an MA series (no allocation — backward scan)
function maSlope(series: (number | null)[], nBars = 5): string {
  const vals: number[] = []
  for (let i = series.length - 1; i >= 0 && vals.length < nBars; i--) {
    if (series[i] !== null) vals.push(series[i] as number)
  }
  if (vals.length < 2) return ""
  const pct = (vals[0] - vals[vals.length - 1]) / vals[vals.length - 1] * 100
  const dir  = pct > 0.05 ? "↑" : pct < -0.05 ? "↓" : "→"
  return `${dir}${Math.abs(pct).toFixed(1)}%（${nBars}日）`
}

// Last non-null value in a nullable series without allocating a copy
function lastNonNull(series: (number | null)[]): number | null {
  for (let i = series.length - 1; i >= 0; i--) {
    if (series[i] !== null) return series[i] as number
  }
  return null
}

// ─── Historical signal outcomes (fed from SignalHistory table) ─────────────────

export interface SignalHistoryEntry {
  signal:      string
  signal_date: Date | string
  confidence:  string
  outcome_5d:  number | null
  outcome_10d: number | null
  outcome_20d: number | null
}

function buildHistorySection(history?: SignalHistoryEntry[]): string {
  if (!history?.length) return ""

  const dateStr = (d: Date | string) =>
    typeof d === "string" ? d.slice(0, 10) : (d as Date).toISOString().slice(0, 10)

  const summarize = (entries: SignalHistoryEntry[], label: string, bullish: boolean): string => {
    const withOutcome = entries.filter(e => e.outcome_10d != null)
    if (!withOutcome.length) return ""
    const wins  = withOutcome.filter(e => bullish ? (e.outcome_10d! > 0) : (e.outcome_10d! < 0)).length
    const avg10 = withOutcome.reduce((s, e) => s + e.outcome_10d!, 0) / withOutcome.length
    const recent = entries.slice(0, 3)
      .map(e => `${dateStr(e.signal_date)}→${e.outcome_10d != null ? (e.outcome_10d >= 0 ? "+" : "") + e.outcome_10d.toFixed(1) + "%" : "計算中"}`)
      .join("、")
    const winPct = Math.round(wins / withOutcome.length * 100)
    return `${label}：${withOutcome.length}次，10日勝率 ${wins}/${withOutcome.length}（${winPct}%），均${avg10 >= 0 ? "+" : ""}${avg10.toFixed(1)}%。近期：${recent}`
  }

  const golden = history.filter(h => h.signal === "golden_cross")
  const death  = history.filter(h => h.signal === "death_cross")
  const lines  = [
    summarize(golden, "黃金交叉", true),
    summarize(death,  "死亡交叉", false),
  ].filter(Boolean)

  return lines.length ? `\n【本標的歷史訊號表現（10日後）】\n${lines.join("\n")}` : ""
}

// ─── Chart analysis ───────────────────────────────────────────────────────────

export async function analyzeChart(
  data:       ChartData,
  question?:  string,
  history?:   SignalHistoryEntry[],
  // Display labels only — ChartData.ma25/ma60 already hold the user's custom
  // periods (D2 decision); without these the prompt claimed「MA25」over an MA5
  // series and the AI narrated the wrong strategy back to the user.
  fastPeriod: number = 25,
  slowPeriod: number = 60
): Promise<string> {
  const lastBar = data.ohlcv.at(-1)
  if (!lastBar) return "資料不足，無法分析。"

  const close = lastBar.close
  const ma25v = lastNonNull(data.ma25)
  const ma60v = lastNonNull(data.ma60)

  // Compute price action structure (swing points, trend phase, ATR)
  const struct = computeStructure(data.ohlcv, data.ma25, data.ma60)

  // 10-day average volume for relative volume column in candle table
  const avgVol10 = data.ohlcv.slice(-10).reduce((s, b) => s + b.volume, 0) / Math.min(10, data.ohlcv.length)

  // Recent 20 candles: O/H/L/C + volume relative to 10d average
  const candleTable = data.ohlcv.slice(-20)
    .map(b => {
      const relVol = avgVol10 > 0 ? ` V×${(b.volume / avgVol10).toFixed(1)}` : ""
      return `  ${b.date}: O=${fmt(b.open)} H=${fmt(b.high)} L=${fmt(b.low)} C=${fmt(b.close)}${relVol}`
    })
    .join("\n")

  // Swing structure string
  const swingStr = struct.swings.length > 0
    ? struct.swings.map(s => `${s.label}@${fmt(s.price)}(${s.date})`).join(" → ")
    : "（樞紐點資料不足）"

  // Entry zone: MA25 ± 1%
  const entryZone = ma25v != null
    ? `${fmt(ma25v * 0.99)}–${fmt(ma25v * 1.01)}`
    : "N/A"

  // ATR as % of price
  const atrPct = close > 0 ? (struct.atr14 / close * 100).toFixed(1) : "N/A"

  // Signal age in days
  const signalDaysAgo = data.signal_date
    ? Math.round((Date.now() - new Date(data.signal_date).getTime()) / 86_400_000)
    : null
  const signalAge = signalDaysAgo != null
    ? `${data.signal_date}，${signalDaysAgo}天前`
    : "近期"

  // Confidence label
  const confLabel = data.confidence === "high" ? "高（成交量放大）" : data.confidence === "medium" ? "中" : "低"

  const signalLabel =
    data.signal === "golden_cross" ? `黃金交叉（${signalAge}，信心度：${confLabel}）`
    : data.signal === "death_cross" ? `死亡交叉（${signalAge}，信心度：${confLabel}）`
    : "無明顯交叉訊號"

  const rsiLabel  = data.rsi != null
    ? `RSI(14)：${data.rsi.toFixed(1)}（${data.rsi >= 70 ? "超買" : data.rsi <= 30 ? "超賣" : data.rsi > 50 ? "偏多" : "偏空"}）`
    : ""
  const macdLabel = data.macdHist != null
    ? `MACD柱狀(12/26/9)：${data.macdHist >= 0 ? "+" : ""}${data.macdHist.toFixed(4)}（${data.macdHist >= 0 ? "多頭動能" : "空頭動能"}）`
    : ""

  // MA slope over last 5 bars
  const ma25Slope = ma25v != null ? ` ${maSlope(data.ma25)}` : ""
  const ma60Slope = ma60v != null ? ` ${maSlope(data.ma60)}` : ""

  const historySection = buildHistorySection(history)

  const context = [
    `標的：${data.symbol}（${assetLabel(data.asset_type, data.symbol)}）`,
    `最新收盤：${fmt(close)}（${lastBar.date}）`,
    `MA${fastPeriod}：${ma25v != null ? fmt(ma25v) : "N/A"}${ma25Slope}（收盤距 MA${fastPeriod}：${ma25v != null ? pctDiff(close, ma25v) : "N/A"}）`,
    `MA${slowPeriod}：${ma60v != null ? fmt(ma60v) : "N/A"}${ma60Slope}（MA${fastPeriod} 距 MA${slowPeriod}：${(ma25v != null && ma60v != null) ? pctDiff(ma25v, ma60v) : "N/A"}）`,
    rsiLabel,
    macdLabel,
    `2560訊號：${signalLabel}`,
    historySection,
    ``,
    `近20日K線（O/H/L/C，成交量相對10日均量）：`,
    candleTable,
    ``,
    `日線擺動結構：${swingStr}`,
    `趨勢階段：${phaseLabel(struct.phase)}`,
    `偏向：${struct.bias === "bullish" ? "看多" : struct.bias === "bearish" ? "看空" : "中性"}`,
    `ATR(14)：${fmt(struct.atr14)}（每日波動約 ${atrPct}%）`,
    ``,
    data.support.length    ? `支撐區：${data.support.map(v => fmt(v)).join("、")}` : "",
    data.resistance.length ? `壓力區：${data.resistance.map(v => fmt(v)).join("、")}` : "",
    `進場區（MA${fastPeriod} ±1%）：${entryZone}`,
    `偏向失效線（MA${slowPeriod}）：${ma60v != null ? fmt(ma60v) : "N/A"}`,
  ].filter(Boolean).join("\n")

  const task = question
    ? `用戶問題：${question}\n\n基於以上資料回答問題，並補充以下六點分析：`
    : "基於以上資料，請給出以下六點結構化分析："

  const prompt = `${context}

${task}

1) 趨勢階段：impulse（推進）、correction（回調）還是 range（盤整）？說明 MA${fastPeriod}/MA${slowPeriod} 排列與斜率方向。
2) 價格結構：從擺動點描述 HH/HL 或 LH/LL 結構，判斷多空誰在控盤。
3) 量價關係：從近期 K 線的成交量倍數（V×），判斷量是否配合方向（放量突破/縮量回調）。
4) 動能確認：RSI 與 MACD 柱狀是否與訊號方向一致？說明超買/超賣風險。
5) 進場區與操作：依 2560戰法，進場區（MA${fastPeriod} ±1%）、入場條件、多方/空方/觀望；若有歷史勝率資料請納入信心評估。
6) 偏向與失效條件：看多/看空/觀望，一句話核心理由，並具體說明哪個收盤價位會使此偏向失效。

每點 1–2 句，嚴格依照六點編號，簡潔有力。`

  return multiChat(prompt, 1200)
}

// ─── Notification insight (1 sentence, optimised for LINE/Telegram push) ─────
//
// Returns a single punchy sentence of context for a cross or proximity alert.
// The caller constructs the structured header/data lines; this adds the "why
// this matters right now" layer that only AI can provide.

export interface SentimentCtx {
  score:   -1 | 0 | 1
  summary: string
}

export async function notifyInsight(
  data:        ChartData,
  signal:      string,
  fastPeriod:  number,
  slowPeriod:  number,
  sentiment?:  SentimentCtx
): Promise<string> {
  const lastBar = data.ohlcv.at(-1)
  if (!lastBar) return ""

  const close  = lastBar.close
  const ma25   = lastNonNull(data.ma25)
  const ma60   = lastNonNull(data.ma60)
  const struct = computeStructure(data.ohlcv, data.ma25, data.ma60)

  const signalCtx = signal === "golden_cross"
    ? `MA${fastPeriod} 剛由下往上穿越 MA${slowPeriod}（黃金交叉），信心度：${data.confidence === "high" ? "高（成交量放大）" : "普通"}`
    : signal === "death_cross"
    ? `MA${fastPeriod} 剛由上往下穿越 MA${slowPeriod}（死亡交叉），信心度：${data.confidence === "high" ? "高（成交量放大）" : "普通"}`
    : `價格接近 MA${fastPeriod}（${data.confidence === "high" ? "高信心度" : "普通"}）`

  const rsiLine  = data.rsi != null      ? `RSI(14)：${data.rsi.toFixed(1)}`                                     : ""
  const macdLine = data.macdHist != null ? `MACD柱：${data.macdHist >= 0 ? "+" : ""}${data.macdHist.toFixed(4)}` : ""
  const sentLine = sentiment
    ? `新聞情緒：${sentiment.score === 1 ? "正面" : sentiment.score === -1 ? "負面" : "中性"}（${sentiment.summary}）`
    : ""
  const indicators = [rsiLine, macdLine, sentLine].filter(Boolean).join("，")

  // fmt(), not the raw float. The prompt below orders the model to quote these
  // numbers verbatim, so a Yahoo float (333.260009765625) fed in here comes
  // back out inside the push message.
  const prompt = `標的：${data.symbol}
收盤：${fmt(close)}，MA${fastPeriod}：${ma25?.toFixed(2) ?? "N/A"}，MA${slowPeriod}：${ma60?.toFixed(2) ?? "N/A"}
訊號：${signalCtx}
趨勢階段：${struct.phase}，偏向：${struct.bias}，ATR(14)：${struct.atr14.toFixed(2)}${indicators ? "\n" + indicators : ""}

用一句繁體中文說明此訊號的操作意義（直接說結論，不要前綴詞如「建議」「根據」，不要標號，不要超過50字）。引用價位時必須使用上方提供的數值，不可自行計算或改寫。`

  try {
    const raw = await chat(prompt)
    return raw.replace(/^[\d\.\s]+/, "").replace(/^(建議|根據|由於|因此|總結)[，：:、]?/, "").trim()
  } catch {
    return ""
  }
}

// ─── Morning digest insight (1–2 sentences per symbol, 8am push) ─────────────
//
// The morning summary used to call analyzeChart, whose six-point mandate
// contradicted its own「用一到兩句話」ask — every symbol ballooned into a full
// analysis, and a multi-symbol digest could blow past Telegram's 4096-char cap
// (the push then 400s and the user receives NOTHING). This builds a compact
// prompt and rides the single-model chat() chain instead of 5-model multiChat.
// Returns "" on failure so the caller can degrade to a raw data line.
export async function morningInsight(
  data:       ChartData,
  fastPeriod: number,
  slowPeriod: number,
  history?:   SignalHistoryEntry[]
): Promise<string> {
  const lastBar = data.ohlcv.at(-1)
  if (!lastBar) return ""

  const maF    = lastNonNull(data.ma25)
  const maS    = lastNonNull(data.ma60)
  const struct = computeStructure(data.ohlcv, data.ma25, data.ma60)

  const sigLabel = data.signal === "golden_cross" ? "黃金交叉" : "死亡交叉"
  const conf     = data.confidence === "high" ? "高（成交量放大）" : "普通"
  const rsiStr   = data.rsi != null      ? `，RSI ${data.rsi.toFixed(1)}` : ""
  const macdStr  = data.macdHist != null ? `，MACD柱 ${data.macdHist >= 0 ? "+" : ""}${data.macdHist.toFixed(4)}` : ""

  const prompt = `標的：${data.symbol}（${assetLabel(data.asset_type, data.symbol)}）
資料截至 ${lastBar.date} 收盤：${fmt(lastBar.close)}
MA${fastPeriod}：${maF != null ? fmt(maF) : "N/A"} ${maSlope(data.ma25)}，MA${slowPeriod}：${maS != null ? fmt(maS) : "N/A"} ${maSlope(data.ma60)}
趨勢階段：${phaseLabel(struct.phase)}，偏向：${struct.bias === "bullish" ? "看多" : struct.bias === "bearish" ? "看空" : "中性"}${rsiStr}${macdStr}
2560訊號：${sigLabel}（近3日內，信心度：${conf}）${buildHistorySection(history)}

早安簡報：用一到兩句繁體中文說明今天的操作方向，以及是否接近好的進出場時機（2560戰法進場區 = MA${fastPeriod} ±1%）。直接說結論，不要前綴詞，不超過80字。引用價位時必須使用上方提供的數值，不可自行計算或改寫。`

  try {
    const raw = await chat(prompt)
    return raw.replace(/^[\d\.\s]+/, "").replace(/^(建議|根據|由於|因此|總結)[，：:、]?/, "").trim()
  } catch {
    return ""
  }
}

// ─── General bot chat ─────────────────────────────────────────────────────────

export interface BotContext {
  watchlist?:    { symbol: string; signal?: string }[]
  recentTrades?: { symbol: string; direction: string; entry_price: number; exit_price?: number | null }[]
}

export async function chatWithContext(question: string, ctx: BotContext): Promise<string> {
  const watchlistStr = ctx.watchlist?.length
    ? `自選清單：${ctx.watchlist.map(w => `${w.symbol}（${w.signal ?? "無訊號"}）`).join("、")}`
    : "自選清單：（無）"

  const tradesStr = ctx.recentTrades?.length
    ? `最近交易：\n${ctx.recentTrades.slice(0, 5).map(t => {
        const pnl = t.exit_price != null
          ? ((t.exit_price - t.entry_price) / t.entry_price * 100).toFixed(1) + "%"
          : "持倉中"
        return `  ${t.symbol} ${t.direction === "long" ? "做多" : "做空"} 進場 ${t.entry_price} → ${pnl}`
      }).join("\n")}`
    : "最近交易：（無）"

  return multiChat(`${watchlistStr}\n${tradesStr}\n\n問題：${question}`)
}
