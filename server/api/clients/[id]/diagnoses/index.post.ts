import { createError, defineEventHandler, getRouterParam, readBody } from 'h3'
import { z } from 'zod'
import { requireStaff } from '../../../../utils/guard'
import { assertStaffCanAccessClient } from '../../../../utils/clinician-access'
import { addClientDiagnosis } from '../../../../utils/client-diagnoses'

const bodySchema = z.object({
  code: z.string().trim().min(3).max(10),
  isPrimary: z.boolean().optional(),
})

/** POST /api/clients/[id]/diagnoses { code, isPrimary? }: add an ICD-10 diagnosis. */
export default defineEventHandler(async (event) => {
  const user = requireStaff(event)
  const clientUserId = getRouterParam(event, 'id')
  if (!clientUserId) throw createError({ statusCode: 400, statusMessage: 'Missing client id' })
  await assertStaffCanAccessClient(event, clientUserId)

  const body = bodySchema.safeParse(await readBody(event))
  if (!body.success) {
    throw createError({ statusCode: 400, statusMessage: 'A valid ICD-10 code is required' })
  }
  return addClientDiagnosis(clientUserId, user.id, body.data)
})
