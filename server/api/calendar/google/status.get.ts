import { z } from 'zod'
import { requireUser } from '../../../utils/guard'
import { prisma } from '../../../utils/prisma'

const statusSchema = z.object({
  connected: z.boolean(),
  status: z.enum(['ACTIVE', 'NEEDS_RECONNECT', 'DISCONNECTED']).nullable(),
  provider: z.enum(['GOOGLE']).nullable(),
  calendarId: z.string().nullable(),
  lastSyncedAt: z.string().datetime().nullable(),
  syncedCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  lastError: z.string().max(160).nullable(),
})

export default defineEventHandler(async (event) => {
  const user = requireUser(event)
  const connection = await prisma.calendarConnection.findUnique({
    where: {
      userId_provider: {
        userId: user.id,
        provider: 'GOOGLE',
      },
    },
    select: {
      status: true,
      provider: true,
      calendarId: true,
      lastSyncedAt: true,
    },
  })
  const [syncedCount, pendingCount, failedCount, latestFailure] = await Promise.all([
    prisma.appointmentCalendarEvent.count({
      where: { userId: user.id, status: 'SYNCED' },
    }),
    prisma.appointmentCalendarEvent.count({
      where: { userId: user.id, status: 'PENDING' },
    }),
    prisma.appointmentCalendarEvent.count({
      where: { userId: user.id, status: 'FAILED' },
    }),
    prisma.appointmentCalendarEvent.findFirst({
      where: {
        userId: user.id,
        status: 'FAILED',
        lastError: { not: null },
      },
      select: { lastError: true },
      orderBy: { updatedAt: 'desc' },
    }),
  ])
  const lastError = latestFailure?.lastError
    ? 'Google Calendar event sync failed. Retry or reconnect the account.'
    : null

  if (!connection) {
    return statusSchema.parse({
      connected: false,
      status: null,
      provider: null,
      calendarId: null,
      lastSyncedAt: null,
      syncedCount,
      pendingCount,
      failedCount,
      lastError,
    })
  }

  return statusSchema.parse({
    connected: connection.status === 'ACTIVE',
    status: connection.status,
    provider: connection.provider,
    calendarId: connection.calendarId,
    lastSyncedAt: connection.lastSyncedAt?.toISOString() ?? null,
    syncedCount,
    pendingCount,
    failedCount,
    lastError,
  })
})
