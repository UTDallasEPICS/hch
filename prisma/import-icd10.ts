/**
 * Loads ICD-10-CM codes into IcdCode (REQ-F-03, #202).
 *
 *   pnpm icd10:import
 *
 * Also run by prisma/seed.ts. Safe to re-run: only changed rows are written.
 * Yearly update steps: docs/icd10-policy.md section 8.
 */
import 'dotenv/config'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3'
import { PrismaClient } from './generated/client'
import { parseIcd10OrderFile } from '../server/utils/icd10-parser'
import { importIcd10Codes, type Icd10ImportSummary } from '../server/utils/icd10-import'
import { COMMON_ICD10_CODES } from '../server/utils/icd10-common'

/** CMS "Code Descriptions in Tabular Order" order file, gzipped. Change both each October. */
export const ICD10_FILE = 'icd10cm_order_2027.txt.gz'
export const ICD10_VERSION = 'FY2027'

export function loadIcd10File() {
  const path = fileURLToPath(new URL(`./data/${ICD10_FILE}`, import.meta.url))
  return parseIcd10OrderFile(gunzipSync(readFileSync(path)).toString('utf8'))
}

export async function ensureIcd10Codes(prisma: PrismaClient): Promise<Icd10ImportSummary> {
  const summary = await importIcd10Codes(prisma, loadIcd10File(), ICD10_VERSION, COMMON_ICD10_CODES)
  // eslint-disable-next-line no-console -- CLI/seed summary output
  console.log(
    `ICD-10 ${summary.version}: ${summary.total} codes ` +
      `(${summary.added} added, ${summary.updated} updated, ` +
      `${summary.retired} retired, ${summary.unchanged} unchanged)`
  )
  if (summary.missingCommonCodes.length) {
    console.warn(
      `ICD-10 common codes not in ${ICD10_VERSION}: ${summary.missingCommonCodes.join(', ')}`
    )
  }
  return summary
}

// Run directly: `pnpm icd10:import`
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const adapter = new PrismaBetterSqlite3({ url: process.env.DATABASE_URL ?? 'file:./dev.db' })
  const prisma = new PrismaClient({ adapter })
  ensureIcd10Codes(prisma)
    .catch((e) => {
      console.error(e)
      process.exitCode = 1
    })
    .finally(() => prisma.$disconnect())
}
