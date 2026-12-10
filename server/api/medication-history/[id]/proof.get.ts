import { createError, defineEventHandler, getRouterParam, setHeader } from 'h3'
import { requireUser } from '../../../utils/guard'
import { assertCanAccessClient } from '../../../utils/clinician-access'
import { attachmentHeader, readProofFile } from '../../../utils/medication-proof'
import { prisma } from '../../../utils/prisma'

// Download a medication proof file (#225). Same access as the history itself:
// the owning client, their assigned clinician, or an admin. Everyone else 403.
export default defineEventHandler(async (event) => {
  requireUser(event)
  const id = getRouterParam(event, 'id')
  if (!id) {
    throw createError({ statusCode: 400, statusMessage: 'Missing id' })
  }

  const record = await prisma.medicationHistory.findUnique({
    where: { id },
    select: { proofPath: true, proofName: true, client: { select: { userId: true } } },
  })
  if (!record) {
    throw createError({ statusCode: 404, statusMessage: 'Medication history not found' })
  }

  // Access check comes before anything about the file itself.
  await assertCanAccessClient(event, record.client.userId)

  if (!record.proofPath) {
    throw createError({ statusCode: 404, statusMessage: 'No proof file uploaded' })
  }
  const file = await readProofFile(record.proofPath)
  if (!file) {
    throw createError({ statusCode: 404, statusMessage: 'Proof file not found on server' })
  }

  setHeader(event, 'Content-Type', file.mimeType)
  setHeader(event, 'Content-Disposition', attachmentHeader(record.proofName || 'proof'))
  setHeader(event, 'Content-Length', file.data.length)
  setHeader(event, 'Cache-Control', 'no-store')
  setHeader(event, 'X-Content-Type-Options', 'nosniff')
  return file.data
})
