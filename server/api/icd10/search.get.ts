import { createError, defineEventHandler, getQuery } from 'h3'
import { z } from 'zod'
import { requireStaff } from '../../utils/guard'
import { prisma } from '../../utils/prisma'
import {
  ICD10_MAX_PAGE_SIZE,
  ICD10_MAX_QUERY_LENGTH,
  searchIcd10Codes,
} from '../../utils/icd10-search'

const querySchema = z.object({
  q: z.string().max(ICD10_MAX_QUERY_LENGTH).default(''),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(ICD10_MAX_PAGE_SIZE).default(25),
})

/**
 * GET /api/icd10/search?q=&page=&pageSize= (REQ-F-03, #203)
 * Staff only. The code list isn't PHI, but there's no reason to expose it publicly.
 */
export default defineEventHandler(async (event) => {
  requireStaff(event)

  const parsed = querySchema.safeParse(getQuery(event))
  if (!parsed.success) {
    throw createError({
      statusCode: 400,
      statusMessage: parsed.error.issues[0]?.message ?? 'Invalid search',
    })
  }

  return searchIcd10Codes(prisma, parsed.data)
})
