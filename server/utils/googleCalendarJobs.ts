import { CalendarAuthError, CalendarProviderError, getValidAccessToken } from './google-calendar'
import { getGoogleCalendarBusyIntervals } from './googleCalendarBusy'
import { getActiveCalendarAuth, syncAppointmentUpsert } from './googleCalendarSync'
import { prisma } from './prisma'

const MAX_SYNC_ATTEMPTS = 5
const RETRY_BATCH_SIZE = 25
const BACKFILL_BATCH_SIZE = 50
const BOOKING_HORIZON_DAYS = 180
const SAFE_SYNC_ERROR = 'Google Calendar event sync failed. Retry or reconnect the account.'

let scheduledRunInProgress = false

function isRetryableNow(attempts: number, updatedAt: Date, now: Date): boolean {
  const backoffMs = 2 ** attempts * 60_000
  return updatedAt.getTime() + backoffMs <= now.getTime()
}

function getRetryWhere(now: Date, userId: string | undefined, pausedUserIds: Set<string>) {
  const failedAttempts = Array.from({ length: MAX_SYNC_ATTEMPTS }, (_, attempts) => ({
    status: 'FAILED' as const,
    attempts,
    updatedAt: {
      lte: new Date(now.getTime() - 2 ** attempts * 60_000),
    },
  }))

  return {
    ...(userId
      ? { userId }
      : pausedUserIds.size > 0
        ? { userId: { notIn: [...pausedUserIds] } }
        : {}),
    attempts: { lt: MAX_SYNC_ATTEMPTS },
    OR: [{ status: 'PENDING' as const }, ...failedAttempts],
  }
}

async function setLastSyncedAt(userId: string): Promise<void> {
  await prisma.calendarConnection.update({
    where: {
      userId_provider: {
        userId,
        provider: 'GOOGLE',
      },
    },
    data: { lastSyncedAt: new Date() },
    select: { id: true },
  })
}

/**
 * Persist PENDING event rows for future appointments belonging to newly
 * connected users. The OAuth callback only sets a durable queue flag.
 */
export async function processPendingCalendarBackfills(userId?: string): Promise<number> {
  const connections = await prisma.calendarConnection.findMany({
    where: {
      status: 'ACTIVE',
      backfillPending: true,
      ...(userId ? { userId } : {}),
    },
    select: {
      userId: true,
      calendarId: true,
    },
    orderBy: { createdAt: 'asc' },
  })

  let queued = 0
  for (const connection of connections) {
    try {
      let afterId: string | undefined
      while (true) {
        const appointments = await prisma.appointment.findMany({
          where: {
            OR: [{ clientId: connection.userId }, { adminId: connection.userId }],
            startTime: { gt: new Date() },
            status: { notIn: ['CANCELLED', 'CANCELED', 'DENIED'] },
            ...(afterId ? { id: { gt: afterId } } : {}),
          },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: BACKFILL_BATCH_SIZE,
        })

        if (appointments.length === 0) {
          break
        }

        const appointmentIds = appointments.map((appointment) => appointment.id)
        const existing = await prisma.appointmentCalendarEvent.findMany({
          where: {
            userId: connection.userId,
            appointmentId: { in: appointmentIds },
          },
          select: { appointmentId: true },
        })
        const existingIds = new Set(existing.map((event) => event.appointmentId))
        const missingIds = appointmentIds.filter((id) => !existingIds.has(id))

        if (missingIds.length > 0) {
          const result = await prisma.appointmentCalendarEvent.createMany({
            data: missingIds.map((appointmentId) => ({
              appointmentId,
              userId: connection.userId,
              calendarId: connection.calendarId,
              status: 'PENDING' as const,
            })),
          })
          queued += result.count
        }

        afterId = appointments[appointments.length - 1]?.id
        if (appointments.length < BACKFILL_BATCH_SIZE) {
          break
        }
      }

      await prisma.calendarConnection.update({
        where: {
          userId_provider: {
            userId: connection.userId,
            provider: 'GOOGLE',
          },
        },
        data: { backfillPending: false },
        select: { id: true },
      })
    } catch (error) {
      console.error('[googleCalendarJobs] Calendar backfill failed', {
        userId: connection.userId,
        errorType: error instanceof Error ? error.name : 'unknown',
      })
    }
  }

  return queued
}

/**
 * Retry due PENDING/FAILED event rows in small sequential batches.
 * The existing sync handlers own the actual Google event writes.
 */
export async function retryFailedSyncs(userId?: string): Promise<{
  processed: number
  synced: number
  failed: number
}> {
  await processPendingCalendarBackfills(userId)

  const totals = { processed: 0, synced: 0, failed: 0 }
  const pausedUserIds = new Set<string>()
  while (true) {
    if (userId && pausedUserIds.has(userId)) {
      break
    }

    const now = new Date()
    const candidates = await prisma.appointmentCalendarEvent.findMany({
      where: getRetryWhere(now, userId, pausedUserIds),
      select: {
        id: true,
        appointmentId: true,
        userId: true,
        status: true,
        attempts: true,
        updatedAt: true,
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: RETRY_BATCH_SIZE,
    })

    const dueCandidates = candidates.filter(
      (row) => row.status === 'PENDING' || isRetryableNow(row.attempts, row.updatedAt, now)
    )
    if (dueCandidates.length === 0) {
      break
    }

    const userIds = [...new Set(dueCandidates.map((row) => row.userId))]
    for (const currentUserId of userIds) {
      const userRows = dueCandidates.filter((row) => row.userId === currentUserId)

      for (const row of userRows) {
        const result = await processRetryCandidate(row, currentUserId)
        if (result === 'paused') {
          pausedUserIds.add(currentUserId)
          break
        }
        totals.processed += 1
        if (result === 'synced') {
          totals.synced += 1
        } else {
          totals.failed += 1
        }
      }
    }

    if (candidates.length < RETRY_BATCH_SIZE) {
      break
    }
  }

  return totals
}

type RetryCandidate = {
  id: string
  appointmentId: string
  userId: string
  status: 'PENDING' | 'FAILED' | 'SYNCED'
  attempts: number
  updatedAt: Date
}

type RetryCandidateResult = 'synced' | 'failed' | 'paused'

async function processRetryCandidate(
  row: RetryCandidate,
  userId: string
): Promise<RetryCandidateResult> {
  try {
    const connection = await prisma.calendarConnection.findUnique({
      where: {
        userId_provider: {
          userId,
          provider: 'GOOGLE',
        },
      },
      select: {
        status: true,
        tokenExpiresAt: true,
      },
    })
    if (!connection || connection.status !== 'ACTIVE') {
      return 'paused'
    }

    const refreshExpected = connection.tokenExpiresAt.getTime() <= Date.now() + 60_000
    const auth = await getActiveCalendarAuth(userId)
    if (!auth) {
      return 'paused'
    }
    if (refreshExpected) {
      await setLastSyncedAt(userId)
    }

    try {
      await syncAppointmentUpsert(row.appointmentId, {
        userId,
        propagateErrors: true,
      })
    } catch (error) {
      if (error instanceof CalendarAuthError) {
        return 'paused'
      }
    }

    const result = await prisma.appointmentCalendarEvent.findUnique({
      where: { id: row.id },
      select: {
        status: true,
        attempts: true,
      },
    })

    if (!result || result.status === 'SYNCED') {
      await setLastSyncedAt(userId)
      return 'synced'
    }

    await prisma.appointmentCalendarEvent.update({
      where: { id: row.id },
      data: {
        status: 'FAILED',
        attempts:
          result.attempts <= row.attempts
            ? Math.min(MAX_SYNC_ATTEMPTS, row.attempts + 1)
            : Math.min(MAX_SYNC_ATTEMPTS, result.attempts),
        lastError: SAFE_SYNC_ERROR,
      },
      select: { id: true },
    })
    return 'failed'
  } catch (error) {
    if (error instanceof CalendarAuthError) {
      return 'paused'
    }
    console.error('[googleCalendarJobs] Calendar event retry failed', {
      eventId: row.id,
      errorType: error instanceof Error ? error.name : 'unknown',
    })
    try {
      await markSyncFailed(row.id, row.attempts)
    } catch (updateError) {
      console.error('[googleCalendarJobs] Could not update failed calendar event', {
        eventId: row.id,
        errorType: updateError instanceof Error ? updateError.name : 'unknown',
      })
    }
    return 'failed'
  }
}

async function markSyncFailed(eventId: string, previousAttempts: number): Promise<void> {
  const existing = await prisma.appointmentCalendarEvent.findUnique({
    where: { id: eventId },
    select: { attempts: true },
  })
  if (!existing) {
    return
  }

  await prisma.appointmentCalendarEvent.update({
    where: { id: eventId },
    data: {
      status: 'FAILED',
      attempts: Math.min(MAX_SYNC_ATTEMPTS, Math.max(previousAttempts + 1, existing.attempts)),
      lastError: SAFE_SYNC_ERROR,
    },
    select: { id: true },
  })
}

/** Refresh ACTIVE clinician calendars over the maximum booking horizon. */
export async function refreshBusyCache(): Promise<void> {
  const clinicians = await prisma.user.findMany({
    where: { role: 'CLINICIAN' },
    select: { id: true },
  })
  const connections = await prisma.calendarConnection.findMany({
    where: {
      status: 'ACTIVE',
      userId: { in: clinicians.map((clinician) => clinician.id) },
    },
    select: { userId: true },
    orderBy: { userId: 'asc' },
  })

  const now = new Date()
  const rangeEnd = new Date(now.getTime() + BOOKING_HORIZON_DAYS * 24 * 60 * 60 * 1000)
  for (const connection of connections) {
    try {
      const result = await getGoogleCalendarBusyIntervals(connection.userId, now, rangeEnd, {
        skipCache: true,
      })
      if (result.degraded) {
        console.warn('[googleCalendarJobs] Busy cache refresh degraded', {
          userId: connection.userId,
        })
      }
    } catch (error) {
      console.error('[googleCalendarJobs] Busy cache refresh failed', {
        userId: connection.userId,
        errorType: error instanceof Error ? error.name : 'unknown',
      })
    }
  }
}

/** Check active credentials and record successful token refreshes. */
export async function checkConnectionHealth(): Promise<void> {
  const connections = await prisma.calendarConnection.findMany({
    where: { status: 'ACTIVE' },
    select: {
      userId: true,
      tokenExpiresAt: true,
    },
    orderBy: { userId: 'asc' },
  })

  for (const connection of connections) {
    const refreshExpected = connection.tokenExpiresAt.getTime() <= Date.now() + 60_000
    try {
      await getValidAccessToken(connection.userId)
      if (refreshExpected) {
        await setLastSyncedAt(connection.userId)
      }
    } catch (error) {
      if (error instanceof CalendarAuthError) {
        continue
      }
      const errorType =
        error instanceof CalendarProviderError
          ? error.name
          : error instanceof Error
            ? error.name
            : 'unknown'
      console.warn('[googleCalendarJobs] Connection health check failed', {
        userId: connection.userId,
        errorType,
      })
    }
  }
}

/** Run each scheduled stage independently; a failure never skips later stages. */
export async function runGoogleCalendarSyncTasks(): Promise<void> {
  if (scheduledRunInProgress) {
    return
  }

  scheduledRunInProgress = true
  try {
    try {
      await retryFailedSyncs()
    } catch (error) {
      console.error('[googleCalendarJobs] Retry job failed', {
        errorType: error instanceof Error ? error.name : 'unknown',
      })
    }

    try {
      await checkConnectionHealth()
    } catch (error) {
      console.error('[googleCalendarJobs] Health job failed', {
        errorType: error instanceof Error ? error.name : 'unknown',
      })
    }

    try {
      await refreshBusyCache()
    } catch (error) {
      console.error('[googleCalendarJobs] Busy cache job failed', {
        errorType: error instanceof Error ? error.name : 'unknown',
      })
    }
  } finally {
    scheduledRunInProgress = false
  }
}
