import { createError, defineEventHandler, getRouterParam, readMultipartFormData } from 'h3'
import { requireClientUser } from '../../../../utils/guard'
import { medicationHistorySelect } from '../../../../utils/medical-history'
import {
  parseProofUpload,
  removeProofFile,
  saveProofFile,
} from '../../../../utils/medication-proof'
import { prisma } from '../../../../utils/prisma'

// Upload or replace the proof file on the client's own medication entry (#225).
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

  const upload = parseProofUpload(await readMultipartFormData(event))
  const storedName = await saveProofFile(upload)

  let updated
  try {
    updated = await prisma.medicationHistory.update({
      where: { id: existing.id },
      data: { proofPath: storedName, proofName: upload.originalName },
      select: medicationHistorySelect,
    })
  } catch (err) {
    // Don't leave an orphaned file behind if the row didn't change.
    await removeProofFile(storedName)
    throw err
  }

  // Replacing: the old file is only removed once the row points at the new one.
  await removeProofFile(existing.proofPath)
  return updated
})
