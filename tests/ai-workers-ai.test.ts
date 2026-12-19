/**
 * Workers AI as the third voice (2026-12-19, replacing NVIDIA and OpenRouter).
 *  - used only when BOTH CF_ACCOUNT_ID and CF_AI_TOKEN are set (a token alone
 *    would call /accounts/undefined/…);
 *  - called last in the chain, at the account's OpenAI-compatible endpoint, with
 *    Gemma's thinking switched off (otherwise the budget goes to thinking);
 *  - NVIDIA and OpenRouter are never called, even with their old keys still set.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

const calls: { url: string; auth: string; body: Record<string, unknown> }[] = []
let failModels = new Set<string>()

beforeEach(() => {
  calls.length = 0
  failModels = new Set()
  vi.resetModules()
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.stubGlobal("fetch", async (url: string, init: { body: string; headers: Record<string, string> }) => {
    const body = JSON.parse(init.body) as Record<string, unknown>
    calls.push({ url, auth: init.headers.Authorization, body })
    if (failModels.has(body.model as string)) return new Response("busy", { status: 503 })
    return new Response(JSON.stringify({ choices: [{ message: { content: `ok:${body.model}` } }] }), { status: 200 })
  })
})

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

function env(o: Record<string, string>) {
  for (const k of ["GROQ_API_KEY", "CF_ACCOUNT_ID", "CF_AI_TOKEN", "NVIDIA_API_KEY", "OPENROUTER_API_KEY"]) vi.stubEnv(k, o[k] ?? "")
}

describe("Workers AI provider", () => {
  it("is the last fallback, at the account endpoint, with thinking off", async () => {
    env({ GROQ_API_KEY: "g", CF_ACCOUNT_ID: "acc123", CF_AI_TOKEN: "cft" })
    failModels = new Set(["openai/gpt-oss-120b", "qwen/qwen3.8-27b"])
    const { chat } = await import("../src/services/ai.js")
    expect(await chat("q")).toBe("ok:@cf/google/gemma-4-26b-a4b-it")
    expect(calls.map(c => c.body.model)).toEqual(["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "@cf/google/gemma-4-26b-a4b-it"])
    const cf = calls[2]
    expect(cf.url).toBe("https://api.cloudflare.com/client/v4/accounts/acc123/ai/v1/chat/completions")
    expect(cf.auth).toBe("Bearer cft")
    expect(cf.body.chat_template_kwargs).toEqual({ enable_thinking: false })
  })

  it("works alone (no Groq key) and counts as an available provider", async () => {
    env({ CF_ACCOUNT_ID: "acc123", CF_AI_TOKEN: "cft" })
    const { chat, hasAnyProviderKey } = await import("../src/services/ai.js")
    expect(hasAnyProviderKey()).toBe(true)
    expect(await chat("q")).toBe("ok:@cf/google/gemma-4-26b-a4b-it")
  })

  it("is skipped when the account id or the token is missing", async () => {
    for (const o of [{ CF_AI_TOKEN: "cft" }, { CF_ACCOUNT_ID: "acc123" }] as Record<string, string>[]) {
      vi.resetModules(); env(o)
      const { hasAnyProviderKey } = await import("../src/services/ai.js")
      expect(hasAnyProviderKey(), JSON.stringify(o)).toBe(false)
    }
  })

  it("never calls NVIDIA or OpenRouter, even with their old keys still set", async () => {
    env({ GROQ_API_KEY: "g", NVIDIA_API_KEY: "n", OPENROUTER_API_KEY: "o" })
    failModels = new Set(["openai/gpt-oss-120b", "qwen/qwen3.8-27b"])
    const { chat } = await import("../src/services/ai.js")
    await expect(chat("q")).rejects.toThrow()
    expect(calls.some(c => /nvidia|openrouter/.test(c.url))).toBe(false)
  })
})

describe("per-provider timeout (Gemma measured 9–16 s on 2026-12-19)", () => {
  // fetch that only ends when the caller aborts it
  function hangingFetch() {
    vi.stubGlobal("fetch", (url: string, init: { body: string; signal: AbortSignal }) => {
      calls.push({ url, auth: "", body: JSON.parse(init.body) })
      return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))
    })
  }
  async function settledAfter(run: () => Promise<unknown>, ms: number) {
    let settled = false
    run().then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(ms)
    return settled
  }
  afterEach(() => { vi.useRealTimers() })

  it("Workers AI gets 30 s: still waiting at 20 s, given up by 30 s", async () => {
    vi.useFakeTimers(); hangingFetch()
    env({ CF_ACCOUNT_ID: "acc123", CF_AI_TOKEN: "cft" })
    const { chat } = await import("../src/services/ai.js")
    let settled = false
    chat("q").then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(10_001)
    expect(settled).toBe(true)
  })

  it("Groq keeps 15 s", async () => {
    vi.useFakeTimers(); hangingFetch()
    env({ GROQ_API_KEY: "g" })
    const { chat } = await import("../src/services/ai.js")
    // two Groq models in sequence, 15 s each
    expect(await settledAfter(() => chat("q"), 30_001)).toBe(true)
    expect(calls).toHaveLength(2)
  })

  it("multiChat drafts honour the same per-provider timeout", async () => {
    vi.useFakeTimers(); hangingFetch()
    env({ GROQ_API_KEY: "g", CF_ACCOUNT_ID: "acc123", CF_AI_TOKEN: "cft" })
    const { multiChat } = await import("../src/services/ai.js")
    let settled = false
    multiChat("q").then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(settled).toBe(false) // nobody answered in the 13 s window: still waiting for Gemma's draft
    await vi.advanceTimersByTimeAsync(10_001)
    expect(settled).toBe(true)
  })

  it("multiChat: Groq failing fast and Gemma answering at 18 s returns Gemma's answer", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("fetch", (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body); calls.push({ url, auth: "", body })
      if (!url.includes("cloudflare")) return Promise.resolve(new Response("busy", { status: 503 }))
      return new Promise(r => setTimeout(() => r(new Response(JSON.stringify({ choices: [{ message: { content: "gemma answer" } }] }))), 18_000))
    })
    env({ GROQ_API_KEY: "g", CF_ACCOUNT_ID: "acc123", CF_AI_TOKEN: "cft" })
    const { multiChat } = await import("../src/services/ai.js")
    const out = multiChat("q")
    await vi.advanceTimersByTimeAsync(18_001)
    await expect(out).resolves.toBe("gemma answer")
  })
})
