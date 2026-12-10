import { createError, defineEventHandler, getRouterParam } from 'h3'
import { requireClientUser } from '../../../../utils/guard'
import { medicationHistorySelect } from '../../../../utils/medical-history'
import { removeProofFile } from '../../../../utils/medication-proof'
import { prisma } from '../../../../utils/prisma'

// Remove the proof file from the client's own medication entry (#225).
export default defineEventHandler(async (event) => {
  const user = requireClientUser(event)
  const id = getRouterParam(event, 'id')
  if (!id) {
    throw createError({ statusCode: 400, statusMessage: 'Missing id' })
  }

  const clientRow = await prisma.client.findUnique({
    where: { userId: user.id },
    select: { id: true },
  })
  // Scoped to this client: someone else's record looks the same as a missing one.
  const existing = clientRow
    ? await prisma.medicationHistory.findFirst({
        where: { id, clientId: clientRow.id },
        select: { id: true, proofPath: true },
      })
    : null
  if (!existing) {
    throw createError({ statusCode: 404, statusMessage: 'Medication history not found' })
  }
  if (!existing.proofPath) {
    throw createError({ statusCode: 404, statusMessage: 'No proof file to remove' })
  }

  const updated = await prisma.medicationHistory.update({
    where: { id: existing.id },
    data: { proofPath: null, proofName: null },
    select: medicationHistorySelect,
  })
  await removeProofFile(existing.proofPath)
  return updated
})
