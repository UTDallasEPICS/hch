/**
 * Codes shown first in the ICD-10 dropdown when the search box is empty
 * (docs/icd10-policy.md section 7). All billable in FY 2027. After editing,
 * re-run `pnpm icd10:import` so IcdCode.isCommon is updated.
 */
export const COMMON_ICD10_CODES: readonly string[] = [
  // Anxiety
  'F41.0',
  'F41.1',
  'F41.9',
  'F40.10',
  'F93.0',
  // Trauma and stress
  'F43.0',
  'F43.10',
  'F43.11',
  'F43.12',
  'F43.89',
  'F43.9',
  // Adjustment
  'F43.20',
  'F43.21',
  'F43.22',
  'F43.23',
  'F43.24',
  'F43.25',
  'F43.29',
  // Grief
  'F43.81',
  // Depression
  'F32.0',
  'F32.1',
  'F32.9',
  'F32.A',
  'F34.1',
  // Sleep
  'F51.01',
  // Family and psychosocial
  'Z63.4',
  'Z63.6',
  'Z63.79',
  'Z63.8',
  'Z65.8',
  'Z73.3',
]
