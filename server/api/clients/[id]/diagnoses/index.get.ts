import { createError, defineEventHandler, getRouterParam } from 'h3'
import { requireStaff } from '../../../../utils/guard'
import { assertStaffCanAccessClient } from '../../../../utils/clinician-access'
import { listClientDiagnoses } from '../../../../utils/client-diagnoses'

/** GET /api/clients/[id]/diagnoses: active diagnoses (primary first) and removed history. */
export default defineEventHandler(async (event) => {
  requireStaff(event)
  const clientUserId = getRouterParam(event, 'id')
  if (!clientUserId) throw createError({ statusCode: 400, statusMessage: 'Missing client id' })
  await assertStaffCanAccessClient(event, clientUserId)
  return listClientDiagnoses(clientUserId)
})
