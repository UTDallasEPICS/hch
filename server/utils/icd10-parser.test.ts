import { describe, it, expect } from 'vitest'
import {
  formatIcd10Code,
  normalizeIcd10SearchCode,
  parseIcd10OrderFile,
  parseIcd10OrderLine,
} from './icd10-parser'

/** Builds a line in the CMS fixed-width layout. */
function orderLine(order: number, code: string, billable: 0 | 1, short: string, long: string) {
  return `${String(order).padStart(5, '0')} ${code.padEnd(7)} ${billable} ${short.padEnd(60)} ${long}`
}

// Real lines from icd10cm_order_2027.txt (with its CRLF line endings).
const HEADER =
  '06006 F41     0 Other anxiety disorders                                      Other anxiety disorders\r'
const GAD =
  '06008 F411    1 Generalized anxiety disorder                                 Generalized anxiety disorder\r'

describe('formatIcd10Code', () => {
  it.each([
    ['F411', 'F41.1'],
    ['F4310', 'F43.10'],
    ['F32A', 'F32.A'],
    ['S0101XA', 'S01.01XA'],
    ['A00', 'A00'],
    [' f411 ', 'F41.1'],
  ])('%s -> %s', (raw, expected) => {
    expect(formatIcd10Code(raw)).toBe(expected)
  })
})

describe('normalizeIcd10SearchCode', () => {
  it('strips dots and spaces and uppercases', () => {
    expect(normalizeIcd10SearchCode('f41.1')).toBe('F411')
    expect(normalizeIcd10SearchCode(' F 43.10 ')).toBe('F4310')
  })
})

describe('parseIcd10OrderLine', () => {
  it('parses a billable code from the real file format', () => {
    expect(parseIcd10OrderLine(GAD)).toEqual({
      code: 'F41.1',
      searchCode: 'F411',
      description: 'Generalized anxiety disorder',
      category: 'F41',
    })
  })

  it('skips category headers (billable flag 0)', () => {
    expect(parseIcd10OrderLine(HEADER)).toBeNull()
  })

  it('uses the long description, not the abbreviated short one', () => {
    const line = orderLine(
      1,
      'F4325',
      1,
      'Adjustment disorder w mixed disturb of emotions and conduct',
      'Adjustment disorder with mixed disturbance of emotions and conduct'
    )
    expect(parseIcd10OrderLine(line)?.description).toBe(
      'Adjustment disorder with mixed disturbance of emotions and conduct'
    )
  })

  it('handles 7-character codes', () => {
    const line = orderLine(2, 'S0101XA', 1, 'Lac w/o fb of scalp, init', 'Laceration of scalp')
    expect(parseIcd10OrderLine(line)).toMatchObject({ code: 'S01.01XA', category: 'S01' })
  })

  it('ignores blank lines', () => {
    expect(parseIcd10OrderLine('')).toBeNull()
    expect(parseIcd10OrderLine('\r')).toBeNull()
  })

  it('throws on a line in the wrong format', () => {
    expect(() => parseIcd10OrderLine('code,description\r')).toThrow(/Unrecognised/)
  })
})

describe('parseIcd10OrderFile', () => {
  it('returns only billable codes, in file order', () => {
    const file = [
      HEADER,
      GAD,
      orderLine(6009, 'F413', 1, 'Other mixed', 'Other mixed anxiety disorders'),
      '',
    ].join('\n')
    expect(parseIcd10OrderFile(file).map((c) => c.code)).toEqual(['F41.1', 'F41.3'])
  })
})
