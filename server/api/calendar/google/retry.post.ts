import { z } from 'zod'
import { readBody } from 'h3'
import { requireUser } from '../../../utils/guard'
import { prisma } from '../../../utils/prisma'
import { retryFailedSyncs } from '../../../utils/googleCalendarJobs'

const retryBodySchema = z.object({}).strict()

export default defineEventHandler(async (event) => {
  const user = requireUser(event)
  retryBodySchema.parse((await readBody(event)) ?? {})

  const reset = await prisma.appointmentCalendarEvent.updateMany({
    where: {
      userId: user.id,
      status: 'FAILED',
    },
    data: {
      attempts: 0,
      status: 'PENDING',
      lastError: null,
    },
  })

  const result = await retryFailedSyncs(user.id)
  return {
    resetCount: reset.count,
    ...result,
  }
})
