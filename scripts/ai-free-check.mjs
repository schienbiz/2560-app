#!/usr/bin/env node
// Weekly check of the free AI models the app uses or could use. No API keys:
// only sources that answer without one (checked live 2026-12-19).
//
//  - Workers AI model in src/services/ai.ts: its docs page answers 200 while the
//    model is listed (the retired nemotron-3-120b page redirects with 302).
//  - Workers AI changelog RSS: items from the last 8 days whose title or text
//    mentions deprecation/retirement are LISTED for a human to read. Not judged:
//    a deprecation notice also names the recommended replacements, so "our model
//    is mentioned" does not mean "our model is going away".
//  - OpenRouter /api/v1/models: free models, diffed against last week's run
//    (state = this workflow's previous artifact), with the provider serving each
//    new one (Google AI Studio's unpaid tier trains on prompts: flagged).
//  - Groq: no keyless model list, and its deprecations page names every model
//    many times, retired or not, so it cannot be read reliably. Reported as
//    "not checked" rather than guessed.
//
// Usage: node scripts/ai-free-check.mjs <state-in.json|-> <state-out.json>
// Prints the Telegram message on stdout.

import { readFileSync, writeFileSync, existsSync } from "node:fs"

const UA = "Mozilla/5.0 (two560-ai-free-check)"
// Providers whose free tier may use prompts for training (owner's rule, 2026-09-12).
export const TRAINS_ON_FREE = ["Google AI Studio", "Google", "NVIDIA", "Nvidia"]

/** `const SOMETHING_MODEL = "id"` lines of src/services/ai.ts. */
export function configuredModels(aiTs) {
  return [...aiTs.matchAll(/^const (\w+_MODEL)\s*=\s*"([^"]+)"/gm)].map(m => ({ name: m[1], id: m[2] }))
}

export function freeModelIds(openrouterModels) {
  return openrouterModels
    .filter(m => m.id.endsWith(":free") || (m.pricing?.prompt === "0" && m.pricing?.completion === "0"))
    .map(m => m.id)
    .sort()
}

export function diff(before, after) {
  const b = new Set(before), a = new Set(after)
  return { added: after.filter(x => !b.has(x)), removed: before.filter(x => !a.has(x)) }
}

/** RSS items newer than `sinceMs` that mention deprecation or retirement. */
export function deprecationItems(rss, sinceMs) {
  const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => m[1])
  const field = (it, tag) => (it.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`)) || [])[1]?.trim() ?? ""
  return items
    .map(it => ({ title: field(it, "title"), link: field(it, "link"), date: Date.parse(field(it, "pubDate")), text: field(it, "description") }))
    .filter(it => it.date >= sinceMs && /deprecat|retir/i.test(`${it.title} ${it.text}`))
    .map(({ title, link }) => ({ title, link }))
}

export function workersAiDocsUrl(id) {
  return `https://developers.cloudflare.com/workers-ai/models/${id.split("/").pop()}/`
}

export function formatReport({ models, cfDocs, deprecations, free, added, removed, providers, firstRun }) {
  const L = ["🧪 2560 每週免費 AI 檢查"]
  L.push("", "目前使用的模型：")
  for (const m of models) {
    if (m.id.startsWith("@cf/")) {
      const s = cfDocs[m.id]
      L.push(`${s === 200 ? "✅" : "⚠️"} ${m.id}（Cloudflare 文件頁 ${s}${s === 200 ? "" : "：可能已停用，請查"}）`)
    } else if (m.name.startsWith("GROQ")) {
      L.push(`➖ ${m.id}（Groq 沒有免金鑰的清單，未檢查）`)
    } else {
      L.push(`➖ ${m.id}（未檢查）`)
    }
  }
  L.push("", deprecations.length ? "Workers AI 近 8 天的停用公告（請人工看）：" : "Workers AI 近 8 天沒有停用公告。")
  for (const d of deprecations) L.push(`• ${d.title}\n  ${d.link}`)
  L.push("", `OpenRouter 免費模型：${free.length} 個${firstRun ? "（第一次執行，下週起比對增減）" : ""}`)
  if (!firstRun) {
    if (!added.length && !removed.length) L.push("與上週相同。")
    for (const id of added) {
      const p = providers[id] ?? []
      const flag = p.some(x => TRAINS_ON_FREE.includes(x)) ? " ⚠️免費層可能拿資料訓練" : ""
      L.push(`＋ ${id}（${p.join("、") || "提供者不明"}）${flag}`)
    }
    for (const id of removed) L.push(`－ ${id}`)
  }
  return L.join("\n")
}

async function get(url, opts = {}) {
  return fetch(url, { headers: { "user-agent": UA }, redirect: "manual", signal: AbortSignal.timeout(30_000), ...opts })
}

async function main() {
  const [stateIn, stateOut] = process.argv.slice(2)
  const prev = stateIn && stateIn !== "-" && existsSync(stateIn) ? JSON.parse(readFileSync(stateIn, "utf8")) : null

  const models = configuredModels(readFileSync(new URL("../src/services/ai.ts", import.meta.url), "utf8"))
  const cfDocs = {}
  for (const m of models.filter(m => m.id.startsWith("@cf/"))) cfDocs[m.id] = (await get(workersAiDocsUrl(m.id))).status

  const rss = await (await get("https://developers.cloudflare.com/changelog/rss/workers-ai.xml")).text()
  const deprecations = deprecationItems(rss, Date.now() - 8 * 86_400_000)

  const all = (await (await get("https://openrouter.ai/api/v1/models")).json()).data
  const free = freeModelIds(all)
  const { added, removed } = prev ? diff(prev.openrouterFree, free) : { added: [], removed: [] }
  const providers = {}
  for (const id of added) {
    const r = await get(`https://openrouter.ai/api/v1/models/${id}/endpoints`)
    providers[id] = r.ok ? ((await r.json()).data?.endpoints ?? []).map(e => e.provider_name) : []
  }

  writeFileSync(stateOut, JSON.stringify({ checkedAt: new Date().toISOString(), openrouterFree: free }, null, 2))
  console.log(formatReport({ models, cfDocs, deprecations, free, added, removed, providers, firstRun: !prev }))
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch(err => { console.error(err); process.exit(1) })
}
