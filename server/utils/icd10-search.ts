import { Prisma, type PrismaClient } from '../../prisma/generated/client'
import { normalizeIcd10SearchCode } from './icd10-parser'

/**
 * ICD-10 code search for the dropdown (REQ-F-03, #203). One page at a time.
 *
 * - Code-like input ("F41", "f41.1", "F411") matches codes by prefix,
 *   ignoring case and the dot.
 * - Otherwise every word must appear in the description ("adjustment anxiety").
 * - Ranking: exact code, then code prefix, then description matches. Common
 *   codes come first within each rank, then alphabetical by code.
 * - Empty input: every active code, common codes first (docs/icd10-policy.md).
 * - Only active codes. Ordering always ends on the unique code, so offset
 *   pages never repeat or skip a code.
 */

export const ICD10_MAX_PAGE_SIZE = 50
export const ICD10_MAX_QUERY_LENGTH = 100

export type Icd10SearchItem = { code: string; description: string; billable: boolean }

export type Icd10SearchResult = {
  items: Icd10SearchItem[]
  page: number
  pageSize: number
  hasMore: boolean
}

const CODE_LIKE = /^[A-Z][0-9][0-9A-Z]{0,5}$/

/** Escape LIKE wildcards so user input like "50%" matches literally. */
function likeEscape(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

export async function searchIcd10Codes(
  db: PrismaClient,
  opts: { q: string; page: number; pageSize: number }
): Promise<Icd10SearchResult> {
  const q = opts.q.trim().slice(0, ICD10_MAX_QUERY_LENGTH)
  const pageSize = Math.min(Math.max(1, opts.pageSize), ICD10_MAX_PAGE_SIZE)
  const page = Math.max(1, opts.page)
  const offset = (page - 1) * pageSize

  const normalized = normalizeIcd10SearchCode(q)
  const isCodeLike = CODE_LIKE.test(normalized)
  const words = q.split(/\s+/).filter(Boolean)

  const descriptionMatch = words.length
    ? Prisma.join(
        words.map((w) => Prisma.sql`description LIKE ${`%${likeEscape(w)}%`} ESCAPE '\\'`),
        ' AND '
      )
    : Prisma.sql`1 = 1`

  let where: Prisma.Sql
  let rank: Prisma.Sql
  if (!q) {
    where = Prisma.sql`1 = 1`
    rank = Prisma.sql`0`
  } else if (isCodeLike) {
    const prefix = `${likeEscape(normalized)}%`
    where = Prisma.sql`(searchCode LIKE ${prefix} ESCAPE '\\' OR (${descriptionMatch}))`
    rank = Prisma.sql`CASE
      WHEN searchCode = ${normalized} THEN 0
      WHEN searchCode LIKE ${prefix} ESCAPE '\\' THEN 1
      ELSE 2 END`
  } else {
    where = descriptionMatch
    rank = Prisma.sql`2`
  }

  // Fetch one extra row to know whether another page exists.
  const rows = await db.$queryRaw<{ code: string; description: string; billable: unknown }[]>`
    SELECT code, description, billable, (${rank}) AS matchRank
    FROM icd_code
    WHERE active = 1 AND ${where}
    ORDER BY matchRank, isCommon DESC, code
    LIMIT ${pageSize + 1} OFFSET ${offset}
  `

  return {
    items: rows.slice(0, pageSize).map((r) => ({
      code: r.code,
      description: r.description,
      billable: Boolean(Number(r.billable)),
    })),
    page,
    pageSize,
    hasMore: rows.length > pageSize,
  }
}
