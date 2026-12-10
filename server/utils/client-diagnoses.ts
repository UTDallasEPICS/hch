import { createError } from 'h3'
import { prisma } from './prisma'
import { normalizeIcd10SearchCode } from './icd10-parser'

/**
 * Client ICD-10 diagnoses (REQ-F-03, #205). Rules from docs/icd10-policy.md:
 * - at most one active primary per client; the first diagnosis added becomes
 *   primary; marking another primary unmarks the old one
 * - no duplicate active code per client
 * - removal is a soft delete (removedAt/removedById), history is kept
 * - only active (current-year) codes can be added
 * - every change writes a ChangeAudit row (entityType DIAGNOSIS) in the same
 *   transaction. No signature is collected for these, so signatureData is ''.
 *
 * Callers must run assertStaffCanAccessClient first. clientUserId is the
 * client's USER id, like every /api/clients/[id] route.
 */

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0]

export type DiagnosisView = {
  id: string
  code: string
  description: string
  /** false if the code was retired in a later ICD-10 release. */
  codeActive: boolean
  isPrimary: boolean
  addedAt: Date
  addedByName: string | null
  removedAt: Date | null
  removedByName: string | null
}

const diagnosisInclude = {
  code: { select: { description: true, active: true } },
  addedBy: { select: { name: true } },
  removedBy: { select: { name: true } },
} as const

function toView(d: {
  id: string
  icdCode: string
  isPrimary: boolean
  addedAt: Date
  removedAt: Date | null
  code: { description: string; active: boolean }
  addedBy: { name: string } | null
  removedBy: { name: string } | null
}): DiagnosisView {
  return {
    id: d.id,
    code: d.icdCode,
    description: d.code.description,
    codeActive: d.code.active,
    isPrimary: d.isPrimary,
    addedAt: d.addedAt,
    addedByName: d.addedBy?.name ?? null,
    removedAt: d.removedAt,
    removedByName: d.removedBy?.name ?? null,
  }
}

async function requireClientId(db: Tx | typeof prisma, clientUserId: string): Promise<string> {
  const client = await db.client.findUnique({
    where: { userId: clientUserId },
    select: { id: true },
  })
  if (!client) throw createError({ statusCode: 404, statusMessage: 'Client not found' })
  return client.id
}

function audit(
  tx: Tx,
  clientUserId: string,
  actorId: string,
  oldValue: unknown,
  newValue: unknown
) {
  return tx.changeAudit.create({
    data: {
      entityType: 'DIAGNOSIS',
      entityId: clientUserId,
      oldValue: oldValue == null ? null : JSON.stringify(oldValue),
      newValue: newValue == null ? null : JSON.stringify(newValue),
      signatureData: '',
      signedById: actorId,
    },
  })
}

export async function listClientDiagnoses(
  clientUserId: string
): Promise<{ active: DiagnosisView[]; removed: DiagnosisView[] }> {
  const clientId = await requireClientId(prisma, clientUserId)
  const rows = await prisma.clientDiagnosis.findMany({
    where: { clientId },
    include: diagnosisInclude,
    orderBy: [{ isPrimary: 'desc' }, { addedAt: 'asc' }],
  })
  const views = rows.map(toView)
  return {
    active: views.filter((d) => !d.removedAt),
    removed: views
      .filter((d) => d.removedAt)
      .sort((a, b) => b.removedAt!.getTime() - a.removedAt!.getTime()),
  }
}

export async function addClientDiagnosis(
  clientUserId: string,
  actorId: string,
  input: { code: string; isPrimary?: boolean }
): Promise<DiagnosisView> {
  return prisma.$transaction(async (tx) => {
    const clientId = await requireClientId(tx, clientUserId)

    const icd = await tx.icdCode.findUnique({
      where: { searchCode: normalizeIcd10SearchCode(input.code) },
      select: { code: true, description: true, active: true },
    })
    if (!icd) {
      throw createError({ statusCode: 400, statusMessage: `Unknown ICD-10 code: ${input.code}` })
    }
    if (!icd.active) {
      throw createError({
        statusCode: 400,
        statusMessage: `${icd.code} is no longer a valid ICD-10 code`,
      })
    }

    const duplicate = await tx.clientDiagnosis.findFirst({
      where: { clientId, icdCode: icd.code, removedAt: null },
      select: { id: true },
    })
    if (duplicate) {
      throw createError({ statusCode: 409, statusMessage: `${icd.code} is already on this client` })
    }

    const currentPrimary = await tx.clientDiagnosis.findFirst({
      where: { clientId, removedAt: null, isPrimary: true },
      select: { id: true, icdCode: true },
    })
    // Only the client's first active diagnosis auto-promotes (icd10-policy §5). After the
    // primary is removed, staff pick the new one, so later adds stay secondary.
    const hasActive =
      currentPrimary !== null ||
      (await tx.clientDiagnosis.count({ where: { clientId, removedAt: null } })) > 0
    const makePrimary = input.isPrimary === true || !hasActive
    if (makePrimary && currentPrimary) {
      await tx.clientDiagnosis.update({
        where: { id: currentPrimary.id },
        data: { isPrimary: false },
      })
    }

    const created = await tx.clientDiagnosis.create({
      data: { clientId, icdCode: icd.code, isPrimary: makePrimary, addedById: actorId },
      include: diagnosisInclude,
    })
    await audit(tx, clientUserId, actorId, null, {
      action: 'ADDED',
      code: icd.code,
      description: icd.description,
      isPrimary: makePrimary,
      ...(makePrimary && currentPrimary ? { previousPrimary: currentPrimary.icdCode } : {}),
    })
    return toView(created)
  })
}

async function requireActiveDiagnosis(tx: Tx, clientId: string, diagnosisId: string) {
  const diagnosis = await tx.clientDiagnosis.findFirst({
    where: { id: diagnosisId, clientId, removedAt: null },
    select: { id: true, icdCode: true, isPrimary: true },
  })
  if (!diagnosis) throw createError({ statusCode: 404, statusMessage: 'Diagnosis not found' })
  return diagnosis
}

export async function removeClientDiagnosis(
  clientUserId: string,
  actorId: string,
  diagnosisId: string
): Promise<DiagnosisView> {
  return prisma.$transaction(async (tx) => {
    const clientId = await requireClientId(tx, clientUserId)
    const diagnosis = await requireActiveDiagnosis(tx, clientId, diagnosisId)

    const removed = await tx.clientDiagnosis.update({
      where: { id: diagnosis.id },
      data: { removedAt: new Date(), removedById: actorId },
      include: diagnosisInclude,
    })
    await audit(
      tx,
      clientUserId,
      actorId,
      { code: diagnosis.icdCode, isPrimary: diagnosis.isPrimary },
      { action: 'REMOVED', code: diagnosis.icdCode }
    )
    return toView(removed)
  })
}

export async function setPrimaryClientDiagnosis(
  clientUserId: string,
  actorId: string,
  diagnosisId: string
): Promise<DiagnosisView> {
  return prisma.$transaction(async (tx) => {
    const clientId = await requireClientId(tx, clientUserId)
    const diagnosis = await requireActiveDiagnosis(tx, clientId, diagnosisId)

    const previous = await tx.clientDiagnosis.findFirst({
      where: { clientId, removedAt: null, isPrimary: true },
      select: { id: true, icdCode: true },
    })
    if (previous?.id === diagnosis.id) {
      const unchanged = await tx.clientDiagnosis.findUniqueOrThrow({
        where: { id: diagnosis.id },
        include: diagnosisInclude,
      })
      return toView(unchanged)
    }
    if (previous) {
      await tx.clientDiagnosis.update({ where: { id: previous.id }, data: { isPrimary: false } })
    }
    const updated = await tx.clientDiagnosis.update({
      where: { id: diagnosis.id },
      data: { isPrimary: true },
      include: diagnosisInclude,
    })
    await audit(
      tx,
      clientUserId,
      actorId,
      { primary: previous?.icdCode ?? null },
      { action: 'PRIMARY_CHANGED', primary: diagnosis.icdCode }
    )
    return toView(updated)
  })
}
