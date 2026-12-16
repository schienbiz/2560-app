/**
 * Cold-start timeouts for Neon (2026-12-16 remind failure). Rules:
 *  - connect_timeout=15 and pool_timeout=20 added when absent, never overriding a
 *    value the URL already sets (pool_timeout caps connect_timeout: measured, see
 *    src/utils/db-url.ts);
 *  - everything else in the URL comes back byte for byte (a mangled connection
 *    string would take the whole app down);
 *  - db.ts actually hands the result to PrismaClient.
 */

import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { withColdStartTimeouts, CONNECT_TIMEOUT_S, POOL_TIMEOUT_S } from "../src/utils/db-url.js"

// No user or password: this repo is public, and the rules here only touch the query.
const NEON = "postgresql://db.example.test:5432/neondb"
const ADDED = "connect_timeout=15&pool_timeout=20"

describe("withColdStartTimeouts", () => {
  it("waits 15 s to connect, and the pool waits longer than that (Prisma: 5 s / 10 s)", () => {
    expect(CONNECT_TIMEOUT_S).toBe(15)
    expect(POOL_TIMEOUT_S).toBeGreaterThan(CONNECT_TIMEOUT_S)
  })

  it("appends to the existing query, keeping every other parameter as written", () => {
    expect(withColdStartTimeouts(`${NEON}?sslmode=require&channel_binding=require`))
      .toBe(`${NEON}?sslmode=require&channel_binding=require&${ADDED}`)
  })

  it("starts a query when the URL has none", () => {
    expect(withColdStartTimeouts(NEON)).toBe(`${NEON}?${ADDED}`)
  })

  it("never overrides a value the URL already sets, first or later", () => {
    expect(withColdStartTimeouts(`${NEON}?connect_timeout=30`)).toBe(`${NEON}?connect_timeout=30&pool_timeout=20`)
    expect(withColdStartTimeouts(`${NEON}?sslmode=require&pool_timeout=0`)).toBe(`${NEON}?sslmode=require&pool_timeout=0&connect_timeout=15`)
    const both = `${NEON}?pool_timeout=5&connect_timeout=3`
    expect(withColdStartTimeouts(both)).toBe(both)
  })

  it("is not fooled by a similar parameter name", () => {
    expect(withColdStartTimeouts(`${NEON}?pool_connect_timeout=2`)).toBe(`${NEON}?pool_connect_timeout=2&${ADDED}`)
  })

  it("does not re-encode existing values (no URLSearchParams round trip)", () => {
    const odd = `${NEON}?options=-c%20search_path%3Dpublic&application_name=a b`
    expect(withColdStartTimeouts(odd)).toBe(`${odd}&${ADDED}`)
  })

  it("handles a trailing ? or & and keeps a fragment last", () => {
    expect(withColdStartTimeouts(`${NEON}?`)).toBe(`${NEON}?${ADDED}`)
    expect(withColdStartTimeouts(`${NEON}?sslmode=require&`)).toBe(`${NEON}?sslmode=require&${ADDED}`)
    expect(withColdStartTimeouts(`${NEON}?sslmode=require#x`)).toBe(`${NEON}?sslmode=require&${ADDED}#x`)
  })

  it("leaves an unset or empty URL alone (Prisma then reads DATABASE_URL itself, as before)", () => {
    expect(withColdStartTimeouts(undefined)).toBeUndefined()
    expect(withColdStartTimeouts("")).toBe("")
  })
})

describe("db.ts", () => {
  it("passes the adjusted DATABASE_URL to PrismaClient as datasourceUrl", () => {
    const src = readFileSync(join(__dirname, "../src/db.ts"), "utf8")
    expect(src).toMatch(/withColdStartTimeouts\(process\.env\.DATABASE_URL\)/)
    expect(src).toMatch(/new PrismaClient\(datasourceUrl \? \{ datasourceUrl \} : undefined\)/)
  })
})
