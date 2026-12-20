/**
 * Weekly free-AI check (scripts/ai-free-check.mjs). Rules:
 *  - reads the configured models from src/services/ai.ts;
 *  - a Workers AI model is ✅ only while its docs page answers 200;
 *  - deprecation notices are listed, never judged (a notice also names the
 *    replacements, so a mention of our model is not a retirement);
 *  - new OpenRouter free models are flagged when served by a provider whose free
 *    tier may train on prompts; the first run has no baseline and lists no diff;
 *  - Groq is reported as not checked, never as fine.
 */

import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
// @ts-expect-error — plain JS script run by the workflow
import { configuredModels, freeModelIds, diff, deprecationItems, formatReport, workersAiDocsUrl } from "../scripts/ai-free-check.mjs"

describe("ai-free-check", () => {
  it("finds every *_MODEL constant in the real ai.ts", () => {
    const models = configuredModels(readFileSync(join(__dirname, "../src/services/ai.ts"), "utf8"))
    expect(models.length).toBeGreaterThan(0)
    expect(models.map((m: { name: string }) => m.name)).toContain("GROQ_MODEL")
  })

  it("free = ':free' suffix or zero prompt and completion price", () => {
    expect(freeModelIds([
      { id: "a/x:free" }, { id: "b/y", pricing: { prompt: "0", completion: "0" } },
      { id: "c/z", pricing: { prompt: "0", completion: "0.1" } }, { id: "d/w" },
    ])).toEqual(["a/x:free", "b/y"])
  })

  it("diff lists added and removed ids", () => {
    expect(diff(["a", "b"], ["b", "c"])).toEqual({ added: ["c"], removed: ["a"] })
  })

  it("lists only recent items that mention deprecation or retirement", () => {
    const item = (t: string, d: string, body = "") =>
      `<item><title><![CDATA[${t}]]></title><link>https://x/${t.length}</link><pubDate>${d}</pubDate><description><![CDATA[${body}]]></description></item>`
    const rss = `<rss><channel>${item("Planned model deprecations", "Thu, 17 Dec 2026 10:00:00 GMT")}${item("New model", "Thu, 17 Dec 2026 10:00:00 GMT", "these will be retired soon")}${item("Faster inference", "Thu, 17 Dec 2026 10:00:00 GMT")}${item("Old deprecations", "Mon, 01 Jun 2026 10:00:00 GMT")}</channel></rss>`
    expect(deprecationItems(rss, Date.parse("2026-12-11T00:00:00Z")).map((i: { title: string }) => i.title)).toEqual(["Planned model deprecations", "New model"])
  })

  it("docs URL is the model's last path segment", () => {
    expect(workersAiDocsUrl("@cf/google/gemma-4-26b-a4b-it")).toBe("https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/")
  })

  const base = {
    models: [{ name: "GROQ_MODEL", id: "openai/gpt-oss-120b" }, { name: "WORKERS_AI_MODEL", id: "@cf/google/gemma-4-26b-a4b-it" }],
    cfDocs: { "@cf/google/gemma-4-26b-a4b-it": 200 }, deprecations: [], free: ["a:free", "b:free"],
    added: [], removed: [], providers: {}, firstRun: false,
  }

  it("✅ for a listed Workers AI model, ⚠️ when its page is gone; Groq is 'not checked'", () => {
    expect(formatReport(base)).toContain("✅ @cf/google/gemma-4-26b-a4b-it")
    expect(formatReport(base)).toContain("openai/gpt-oss-120b（Groq 沒有免金鑰的清單，未檢查）")
    const gone = formatReport({ ...base, cfDocs: { "@cf/google/gemma-4-26b-a4b-it": 302 } })
    expect(gone).toContain("⚠️ @cf/google/gemma-4-26b-a4b-it（Cloudflare 文件頁 302：可能已停用，請查）")
  })

  it("flags a new free model served by Google AI Studio, not one served elsewhere", () => {
    const r = formatReport({ ...base, added: ["g:free", "z:free"], removed: ["old:free"], providers: { "g:free": ["Google AI Studio"], "z:free": ["Z.ai"] } })
    expect(r).toContain("＋ g:free（Google AI Studio） ⚠️免費層可能拿資料訓練")
    expect(r).toContain("＋ z:free（Z.ai）\n")
    expect(r).toContain("－ old:free")
  })

  it("the first run states it has no baseline and lists no diff", () => {
    const r = formatReport({ ...base, firstRun: true, added: ["x"] })
    expect(r).toContain("第一次執行")
    expect(r).not.toContain("＋")
  })

  it("lists deprecation notices with their links", () => {
    const r = formatReport({ ...base, deprecations: [{ title: "Planned model deprecations", link: "https://x/1" }] })
    expect(r).toContain("• Planned model deprecations\n  https://x/1")
  })
})
