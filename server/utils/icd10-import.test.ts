import { describe, it, expect } from 'vitest'
import { planIcd10Import, type ExistingIcd10Code } from './icd10-import'
import type { ParsedIcd10Code } from './icd10-parser'

const parsed = (code: string, description = `desc ${code}`): ParsedIcd10Code => ({
  code,
  searchCode: code.replace('.', ''),
  description,
  category: code.slice(0, 3),
})

const existing = (code: string, overrides: Partial<ExistingIcd10Code> = {}): ExistingIcd10Code => ({
  code,
  description: `desc ${code}`,
  isCommon: false,
  version: 'FY2027',
  active: true,
  ...overrides,
})

describe('planIcd10Import', () => {
  it('creates everything on an empty database, flagging common codes', () => {
    const plan = planIcd10Import([], [parsed('F41.1'), parsed('A00.0')], 'FY2027', ['F41.1'])
    expect(plan.toCreate).toEqual([
      { ...parsed('F41.1'), isCommon: true, version: 'FY2027' },
      { ...parsed('A00.0'), isCommon: false, version: 'FY2027' },
    ])
    expect(plan.toUpdate).toEqual([])
    expect(plan.toRetire).toEqual([])
  })

  it('is a no-op when the database already matches (re-running changes nothing)', () => {
    const plan = planIcd10Import(
      [existing('F41.1', { isCommon: true }), existing('A00.0')],
      [parsed('F41.1'), parsed('A00.0')],
      'FY2027',
      ['F41.1']
    )
    expect(plan).toMatchObject({ toCreate: [], toUpdate: [], toRetire: [], unchanged: 2 })
  })

  it('yearly update: adds new codes, bumps version, updates descriptions, retires dropped codes', () => {
    const plan = planIcd10Import(
      [
        existing('F41.1', { version: 'FY2026' }),
        existing('A00.0', { version: 'FY2026', description: 'old wording' }),
        existing('D69.1', { version: 'FY2026' }),
      ],
      [parsed('F41.1'), parsed('A00.0', 'new wording'), parsed('Z99.9')],
      'FY2027',
      []
    )
    expect(plan.toCreate.map((c) => c.code)).toEqual(['Z99.9'])
    expect(plan.toUpdate).toEqual([
      { code: 'F41.1', data: { version: 'FY2027' } },
      { code: 'A00.0', data: { description: 'new wording', version: 'FY2027' } },
    ])
    expect(plan.toRetire).toEqual(['D69.1'])
  })

  it('reactivates a code that comes back in a later file', () => {
    const plan = planIcd10Import(
      [existing('F41.1', { active: false, version: 'FY2026' })],
      [parsed('F41.1')],
      'FY2027',
      []
    )
    expect(plan.toUpdate).toEqual([{ code: 'F41.1', data: { version: 'FY2027', active: true } }])
  })

  it('does not retire an already-inactive code again', () => {
    const plan = planIcd10Import([existing('D69.1', { active: false })], [], 'FY2027', [])
    expect(plan.toRetire).toEqual([])
  })

  it('updates isCommon when the common list changes, and un-commons retired codes', () => {
    const plan = planIcd10Import(
      [
        existing('F41.1'),
        existing('F41.9', { isCommon: true }),
        existing('X00.0', { isCommon: true }),
      ],
      [parsed('F41.1'), parsed('F41.9')],
      'FY2027',
      ['F41.1', 'F99.9']
    )
    expect(plan.toUpdate).toEqual([
      { code: 'F41.1', data: { isCommon: true } },
      { code: 'F41.9', data: { isCommon: false } },
      { code: 'X00.0', data: { isCommon: false } },
    ])
    expect(plan.toRetire).toEqual(['X00.0'])
    expect(plan.missingCommonCodes).toEqual(['F99.9'])
  })

  it('rejects a file with duplicate codes', () => {
    expect(() => planIcd10Import([], [parsed('F41.1'), parsed('F41.1')], 'FY2027', [])).toThrow(
      /Duplicate/
    )
  })
})
