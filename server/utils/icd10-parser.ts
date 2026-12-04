/**
 * Parser for the CMS ICD-10-CM "Code Descriptions in Tabular Order" file
 * (icd10cm_order_<year>.txt). See docs/icd10-policy.md section 8.
 *
 * Fixed-width, 1-based columns:
 *   1-5   order number
 *   7-13  code, no dot, space-padded (e.g. "F411   ")
 *   15    1 = billable (valid for HIPAA claims), 0 = category header
 *   17-76 short description
 *   78+   long description
 */

export type ParsedIcd10Code = {
  code: string // "F41.1"
  searchCode: string // "F411"
  description: string // long description
  category: string // "F41"
}

/** "F411" -> "F41.1"; codes of 3 characters have no dot ("A00" stays "A00"). */
export function formatIcd10Code(raw: string): string {
  const code = raw.trim().toUpperCase()
  return code.length > 3 ? `${code.slice(0, 3)}.${code.slice(3)}` : code
}

/** "f41.1" / " F411 " -> "F411". Used for both stored searchCode and user queries. */
export function normalizeIcd10SearchCode(input: string): string {
  return input.replace(/[\s.]/g, '').toUpperCase()
}

/**
 * Parses one line. Returns null for category headers (billable flag 0) and
 * blank lines, since only billable codes are imported (policy section 2).
 * Throws on a line that doesn't match the format, so a wrong file fails loudly.
 */
export function parseIcd10OrderLine(line: string): ParsedIcd10Code | null {
  const trimmed = line.replace(/\r$/, '')
  if (trimmed.trim() === '') return null

  const rawCode = trimmed.slice(6, 13).trim()
  const billableFlag = trimmed.charAt(14)
  const longDescription = trimmed.slice(77).trim()

  if (!/^[A-Z][0-9A-Z]{2,6}$/.test(rawCode) || (billableFlag !== '0' && billableFlag !== '1')) {
    throw new Error(`Unrecognised ICD-10 order file line: ${JSON.stringify(trimmed.slice(0, 40))}`)
  }
  if (billableFlag === '0') return null

  const description = longDescription || trimmed.slice(16, 76).trim()
  if (!description) {
    throw new Error(`ICD-10 code ${rawCode} has no description`)
  }

  return {
    code: formatIcd10Code(rawCode),
    searchCode: normalizeIcd10SearchCode(rawCode),
    description,
    category: rawCode.slice(0, 3),
  }
}

/** Parses a whole order file and returns the billable codes in file order. */
export function parseIcd10OrderFile(text: string): ParsedIcd10Code[] {
  const codes: ParsedIcd10Code[] = []
  for (const line of text.split('\n')) {
    const parsed = parseIcd10OrderLine(line)
    if (parsed) codes.push(parsed)
  }
  return codes
}
