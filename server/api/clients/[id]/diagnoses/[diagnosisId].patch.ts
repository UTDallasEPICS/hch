import { createError, defineEventHandler, getRouterParam, readBody } from 'h3'
import { requireStaff } from '../../../../utils/guard'
import { assertStaffCanAccessClient } from '../../../../utils/clinician-access'
import { setPrimaryClientDiagnosis } from '../../../../utils/client-diagnoses'

/**
 * PATCH /api/clients/[id]/diagnoses/[diagnosisId] { isPrimary: true }:
 * make this the primary diagnosis (the old primary is unmarked).
 */
export default defineEventHandler(async (event) => {
  const user = requireStaff(event)
  const clientUserId = getRouterParam(event, 'id')
  const diagnosisId = getRouterParam(event, 'diagnosisId')
  if (!clientUserId || !diagnosisId) {
    throw createError({ statusCode: 400, statusMessage: 'Missing client or diagnosis id' })
  }
  await assertStaffCanAccessClient(event, clientUserId)

  const body = await readBody<{ isPrimary?: unknown }>(event)
  if (body?.isPrimary !== true) {
    throw createError({
      statusCode: 400,
      statusMessage:
        'Only { isPrimary: true } is supported; mark another diagnosis primary instead',
    })
  }
  return setPrimaryClientDiagnosis(clientUserId, user.id, diagnosisId)
})
