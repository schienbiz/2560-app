/**
 * Chart routes — public, no auth required.
 *
 * GET /api/chart/:symbol?days=90
 *   Returns OHLCV + MA25 + MA60 + signal for the given symbol.
 *   Tries cache first; falls back to the appropriate adapter.
 *
 * GET /api/signal/:symbol
 *   Returns only the current signal (lighter response for watchlist list view).
 */

import { Hono } from "hono"
import { getAdapter } from "../adapters/index.js"
import { resolveSymbolForRead } from "../utils/symbol.js"
import { getCachedOHLCV, upsertOHLCV } from "../cache.js"
import { dropClosedDays } from "../utils/closed-days.js"
import { computeMA } from "../engine/index.js"
import { scoreSignal, hasSufficientBars } from "../engine/signal.js"
import { computeSR } from "../engine/sr.js"
import { computeStructure } from "../engine/structure.js"
import type { ChartData } from "../engine/types.js"

export const chartRouter = new Hono()

chartRouter.get("/chart/:symbol", async c => {
  const symbol     = c.req.param("symbol").toUpperCase()
  const days       = Math.min(parseInt(c.req.query("days") ?? "90", 10), 365)
  const fastPeriod = Math.min(Math.max(parseInt(c.req.query("fast_period") ?? "25", 10), 2), 200)
  const slowPeriod = Math.min(Math.max(parseInt(c.req.query("slow_period") ?? "60", 10), 3), 200)

  try {
    // Canonicalise BEFORE the symbol is used as a cache key. This handler takes
    // the symbol from the URL and writes OhlcvCache under it, so a bare "2330"
    // — the shape every pre-v1.7.0 notification deep link still carries —
    // recreates the alias the migration merged away.
    const { symbol: normalizedSymbol, assetType } = await resolveSymbolForRead(symbol)
    const { adapter } = getAdapter(normalizedSymbol)

    // Try cache first
    let ohlcv = await getCachedOHLCV(normalizedSymbol, assetType, days)

    if (!ohlcv) {
      ohlcv = await adapter.fetchOHLCV(normalizedSymbol, days)
      if (ohlcv.length === 0) return c.json({ error: `Symbol not found: ${normalizedSymbol}` }, 404)
      await upsertOHLCV(normalizedSymbol, adapter.getSource(), ohlcv).catch(() => {})  // non-blocking
    }

    ohlcv = await dropClosedDays(normalizedSymbol, ohlcv)
    const closes = ohlcv.map(b => b.close)
    const ma25   = computeMA(closes, fastPeriod)
    const ma60   = computeMA(closes, slowPeriod)
    // Use scoreSignal with the already-computed MAs (respects custom periods;
    // avoids the redundant MA recomputation inside analyzeSymbol)
    const result = scoreSignal(ohlcv, ma25, ma60)

    // Thin history (e.g. a cache under-provisioned for a large slow_period, or a
    // freshly-listed symbol) can't produce a trustworthy slow-MA cross — suppress
    // the signal and flag it rather than showing a phantom cross off the just-
    // initialized MA.
    const enough = hasSufficientBars(ohlcv.length, slowPeriod)

    const sr      = computeSR(ohlcv)
    const struct  = computeStructure(ohlcv, ma25, ma60)

    const data: ChartData = {
      symbol:      normalizedSymbol,
      asset_type:  assetType,
      ohlcv,
      ma25,
      ma60,
      signal:      enough ? result.signal : "none",
      confidence:  enough ? result.confidence : "low",
      signal_date: enough && result.crossIndex !== null ? ohlcv[result.crossIndex]?.date ?? null : null,
      support:     sr.support,
      resistance:  sr.resistance,
      rsi:         result.rsi,
      macdHist:    result.macdHist,
      insufficient_history: !enough,
    }

    return c.json({ ...data, swings: struct.swings })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[chart] ${symbol}:`, message)
    const isNotFound = message.includes("404") || message.toLowerCase().includes("no data for symbol")
    return c.json({ error: message }, isNotFound ? 404 : 500)
  }
})

chartRouter.get("/signal/:symbol", async c => {
  const symbol = c.req.param("symbol").toUpperCase()
  try {
    // Same cache-key canonicalisation as /chart/:symbol above.
    const { symbol: normalizedSymbol, assetType } = await resolveSymbolForRead(symbol)
    const { adapter } = getAdapter(normalizedSymbol)

    let ohlcv = await getCachedOHLCV(normalizedSymbol, assetType, 90)
    if (!ohlcv) {
      ohlcv = await adapter.fetchOHLCV(normalizedSymbol, 90)
      await upsertOHLCV(normalizedSymbol, adapter.getSource(), ohlcv).catch(() => {})
    }

    ohlcv = await dropClosedDays(normalizedSymbol, ohlcv)
    const closes = ohlcv.map(b => b.close)
    const ma25   = computeMA(closes, 25)
    const ma60   = computeMA(closes, 60)
    const result = scoreSignal(ohlcv, ma25, ma60)
    return c.json({
      symbol:      normalizedSymbol,
      signal:      result.signal,
      confidence:  result.confidence,
      signal_date: result.crossIndex !== null ? ohlcv[result.crossIndex]?.date ?? null : null,
      ma25:        result.ma25,
      ma60:        result.ma60,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const isNotFound = message.includes("404") || message.toLowerCase().includes("no data for symbol")
    return c.json({ error: message }, isNotFound ? 404 : 500)
  }
})
