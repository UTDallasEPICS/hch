import type { PrismaClient } from '../../prisma/generated/client'
import type { ParsedIcd10Code } from './icd10-parser'

/**
 * Re-runnable ICD-10 import (REQ-F-03, #202). Works out what changed between
 * the database and a parsed CMS file, then writes only that, so re-running on
 * an up-to-date database does nothing. Codes are never deleted: ones missing
 * from the new file are marked inactive (docs/icd10-policy.md section 8).
 */

export type ExistingIcd10Code = {
  code: string
  description: string
  isCommon: boolean
  version: string
  active: boolean
}

export type Icd10ImportPlan = {
  toCreate: (ParsedIcd10Code & { isCommon: boolean; version: string })[]
  /** Existing codes whose description, isCommon, version or active flag changed. */
  toUpdate: { code: string; data: Partial<Omit<ExistingIcd10Code, 'code'>> }[]
  /** Active codes that are no longer in the file. */
  toRetire: string[]
  unchanged: number
  /** Common codes that aren't billable codes in this file (likely a typo or retired code). */
  missingCommonCodes: string[]
}

export function planIcd10Import(
  existing: ExistingIcd10Code[],
  incoming: ParsedIcd10Code[],
  version: string,
  commonCodes: readonly string[]
): Icd10ImportPlan {
  const common = new Set(commonCodes)
  const existingByCode = new Map(existing.map((e) => [e.code, e]))
  const incomingCodes = new Set<string>()

  const plan: Icd10ImportPlan = {
    toCreate: [],
    toUpdate: [],
    toRetire: [],
    unchanged: 0,
    missingCommonCodes: [],
  }

  for (const code of incoming) {
    if (incomingCodes.has(code.code)) {
      throw new Error(`Duplicate ICD-10 code in import file: ${code.code}`)
    }
    incomingCodes.add(code.code)

    const isCommon = common.has(code.code)
    const current = existingByCode.get(code.code)
    if (!current) {
      plan.toCreate.push({ ...code, isCommon, version })
      continue
    }

    const data: Partial<Omit<ExistingIcd10Code, 'code'>> = {}
    if (current.description !== code.description) data.description = code.description
    if (current.isCommon !== isCommon) data.isCommon = isCommon
    if (current.version !== version) data.version = version
    if (!current.active) data.active = true
    if (Object.keys(data).length) plan.toUpdate.push({ code: code.code, data })
    else plan.unchanged += 1
  }

  for (const current of existing) {
    if (incomingCodes.has(current.code)) continue
    if (current.active) plan.toRetire.push(current.code)
    // A retired code can't stay "common": it's no longer selectable.
    if (current.isCommon) plan.toUpdate.push({ code: current.code, data: { isCommon: false } })
  }

  plan.missingCommonCodes = commonCodes.filter((c) => !incomingCodes.has(c))
  return plan
}

export type Icd10ImportSummary = {
  version: string
  total: number
  added: number
  updated: number
  retired: number
  unchanged: number
  missingCommonCodes: string[]
}

const BATCH_SIZE = 1000

function chunks<T>(items: T[], size = BATCH_SIZE): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

export async function importIcd10Codes(
  prisma: PrismaClient,
  incoming: ParsedIcd10Code[],
  version: string,
  commonCodes: readonly string[]
): Promise<Icd10ImportSummary> {
  const existing = await prisma.icdCode.findMany({
    select: { code: true, description: true, isCommon: true, version: true, active: true },
  })
  const plan = planIcd10Import(existing, incoming, version, commonCodes)

  for (const batch of chunks(plan.toCreate)) {
    await prisma.icdCode.createMany({
      data: batch.map((c) => ({ ...c, billable: true, active: true })),
    })
  }

  // Most yearly updates only bump `version`; group identical changes into
  // updateMany calls instead of one query per code.
  const grouped = new Map<string, string[]>()
  const individual: Icd10ImportPlan['toUpdate'] = []
  for (const u of plan.toUpdate) {
    if (u.data.description !== undefined) {
      individual.push(u)
      continue
    }
    const key = JSON.stringify(u.data)
    grouped.set(key, [...(grouped.get(key) ?? []), u.code])
  }
  for (const [key, codes] of grouped) {
    const data = JSON.parse(key) as Icd10ImportPlan['toUpdate'][number]['data']
    for (const batch of chunks(codes)) {
      await prisma.icdCode.updateMany({ where: { code: { in: batch } }, data })
    }
  }
  for (const batch of chunks(individual)) {
    await prisma.$transaction(
      batch.map((u) => prisma.icdCode.update({ where: { code: u.code }, data: u.data }))
    )
  }

  for (const batch of chunks(plan.toRetire)) {
    await prisma.icdCode.updateMany({ where: { code: { in: batch } }, data: { active: false } })
  }

  return {
    version,
    total: incoming.length,
    added: plan.toCreate.length,
    updated: plan.toUpdate.length,
    retired: plan.toRetire.length,
    unchanged: plan.unchanged,
    missingCommonCodes: plan.missingCommonCodes,
  }
}
