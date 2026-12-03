import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { COMMON_ICD10_CODES } from './icd10-common'
import { parseIcd10OrderFile } from './icd10-parser'

// Guards the hand-written common list against typos and against codes the
// committed CMS file doesn't contain (e.g. after a yearly update).
describe('COMMON_ICD10_CODES', () => {
  it('are all billable codes in the committed CMS file, with no duplicates', () => {
    const file = fileURLToPath(
      new URL('../../prisma/data/icd10cm_order_2027.txt.gz', import.meta.url)
    )
    const codes = new Set(
      parseIcd10OrderFile(gunzipSync(readFileSync(file)).toString('utf8')).map((c) => c.code)
    )
    expect(codes.size).toBe(74879)
    expect(COMMON_ICD10_CODES.filter((c) => !codes.has(c))).toEqual([])
    expect(new Set(COMMON_ICD10_CODES).size).toBe(COMMON_ICD10_CODES.length)
  })
})
