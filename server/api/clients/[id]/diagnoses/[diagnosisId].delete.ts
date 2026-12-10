import { createError, defineEventHandler, getRouterParam } from 'h3'
import { requireStaff } from '../../../../utils/guard'
import { assertStaffCanAccessClient } from '../../../../utils/clinician-access'
import { removeClientDiagnosis } from '../../../../utils/client-diagnoses'

/** DELETE /api/clients/[id]/diagnoses/[diagnosisId]: soft delete (kept in history). */
export default defineEventHandler(async (event) => {
  const user = requireStaff(event)
  const clientUserId = getRouterParam(event, 'id')
  const diagnosisId = getRouterParam(event, 'diagnosisId')
  if (!clientUserId || !diagnosisId) {
    throw createError({ statusCode: 400, statusMessage: 'Missing client or diagnosis id' })
  }
  await assertStaffCanAccessClient(event, clientUserId)
  return removeClientDiagnosis(clientUserId, user.id, diagnosisId)
})
