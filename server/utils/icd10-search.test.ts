/**
 * Runs the real search SQL against a throwaway SQLite database created from
 * the #201 migration, so ranking and paging are tested for real (a mocked
 * $queryRaw wouldn't prove anything).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3'
import { PrismaClient } from '../../prisma/generated/client'
import { searchIcd10Codes } from './icd10-search'

const migrationsDir = fileURLToPath(new URL('../../prisma/migrations', import.meta.url))
const icdMigration = readdirSync(migrationsDir).find((d) =>
  d.endsWith('_icd10_codes_and_client_diagnoses')
)!

const CODES: [code: string, description: string, isCommon?: boolean, active?: boolean][] = [
  ['F41.0', 'Panic disorder [episodic paroxysmal anxiety]', true],
  ['F41.1', 'Generalized anxiety disorder', true],
  ['F41.3', 'Other mixed anxiety disorders'],
  ['F41.8', 'Other specified anxiety disorders'],
  ['F41.9', 'Anxiety disorder, unspecified', true],
  ['F43.22', 'Adjustment disorder with anxiety', true],
  ['F43.23', 'Adjustment disorder with mixed anxiety and depressed mood', true],
  ['F43.20', 'Adjustment disorder, unspecified', true],
  ['A00.0', 'Cholera due to Vibrio cholerae 01, biovar cholerae'],
  ['C91.00', 'Acute lymphoblastic leukemia not having achieved remission'],
  ['Z99.9', 'Discount of 50% applied', false],
  ['D69.1', 'Qualitative platelet defects (retired)', false, false],
]

let dir: string
let db: PrismaClient

const search = (q: string, page = 1, pageSize = 25) => searchIcd10Codes(db, { q, page, pageSize })
const codesOf = async (q: string, page = 1, pageSize = 25) =>
  (await search(q, page, pageSize)).items.map((i) => i.code)

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'icd10-search-'))
  db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${join(dir, 't.db')}` }) })
  const sql = readFileSync(join(migrationsDir, icdMigration, 'migration.sql'), 'utf8')
  for (const stmt of sql
    .split(';')
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean)) {
    await db.$executeRawUnsafe(stmt)
  }
  await db.icdCode.createMany({
    data: CODES.map(([code, description, isCommon = false, active = true]) => ({
      code,
      searchCode: code.replace('.', ''),
      description,
      category: code.slice(0, 3),
      isCommon,
      active,
      version: 'FY2027',
    })),
  })
})

afterAll(async () => {
  await db.$disconnect()
  rmSync(dir, { recursive: true, force: true })
})

describe('searchIcd10Codes', () => {
  it('finds a code with or without the dot, any case', async () => {
    expect((await codesOf('F41.1'))[0]).toBe('F41.1')
    expect((await codesOf('f411'))[0]).toBe('F41.1')
    expect((await codesOf(' f41.1 '))[0]).toBe('F41.1')
  })

  it('ranks the exact code first, then other codes with that prefix', async () => {
    // Exact match beats the common-code ordering of the prefix matches.
    expect(await codesOf('F41.3')).toEqual(['F41.3'])
    expect(await codesOf('F41')).toEqual(['F41.0', 'F41.1', 'F41.9', 'F41.3', 'F41.8'])
  })

  it('matches every word of a description search, case-insensitively', async () => {
    expect(await codesOf('ADJUSTMENT anxiety')).toEqual(['F43.22', 'F43.23'])
    expect(await codesOf('leukemia')).toEqual(['C91.00'])
  })

  it('treats LIKE wildcards in the input literally', async () => {
    expect(await codesOf('50%')).toEqual(['Z99.9'])
    expect(await codesOf('%')).toEqual(['Z99.9'])
    expect(await codesOf('_')).toEqual([])
  })

  it('returns common codes first for an empty search', async () => {
    const codes = await codesOf('', 1, 6)
    expect(codes).toEqual(['F41.0', 'F41.1', 'F41.9', 'F43.20', 'F43.22', 'F43.23'])
  })

  it('never returns inactive (retired) codes', async () => {
    expect(await codesOf('D69')).toEqual([])
    expect(await codesOf('platelet')).toEqual([])
  })

  it('pages through results with no repeats or gaps, and reports hasMore', async () => {
    const all = await codesOf('', 1, 50)
    const paged: string[] = []
    let page = 1
    let hasMore = true
    while (hasMore) {
      const r = await search('', page++, 3)
      paged.push(...r.items.map((i) => i.code))
      hasMore = r.hasMore
    }
    expect(paged).toEqual(all)
    expect(all).toHaveLength(CODES.filter(([, , , active = true]) => active).length)
  })

  it('returns an empty last page past the end', async () => {
    expect(await search('anxiety', 99, 25)).toMatchObject({ items: [], hasMore: false, page: 99 })
  })

  it('returns billable as a boolean', async () => {
    expect((await search('F41.1')).items[0]).toEqual({
      code: 'F41.1',
      description: 'Generalized anxiety disorder',
      billable: true,
    })
  })
})
