import { PrismaClient } from "@prisma/client"
import { withColdStartTimeouts } from "./utils/db-url.js"

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient }

// connect_timeout=15 + pool_timeout=20 unless the URL sets them: a cold Neon compute
// needs longer than Prisma's 5 s / 10 s defaults (see utils/db-url.ts). With
// DATABASE_URL unset nothing is passed and Prisma behaves as before.
const datasourceUrl = withColdStartTimeouts(process.env.DATABASE_URL)

export const db = globalForPrisma.prisma ?? new PrismaClient(datasourceUrl ? { datasourceUrl } : undefined)

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = db
}
