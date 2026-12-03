import { z } from 'zod'
import { readBody } from 'h3'
import { requireUser } from '../../../utils/guard'
import { prisma } from '../../../utils/prisma'
import { decryptToken } from '../../../utils/calendar-token-encryption'
import { syncAppointmentDelete } from '../../../utils/googleCalendarSync'

const disconnectSchema = z
  .object({
    deleteEvents: z.boolean().default(false),
  })
  .strict()

export default defineEventHandler(async (event) => {
  const body = disconnectSchema.parse((await readBody(event)) ?? {})
  const user = requireUser(event)
  const connection = await prisma.calendarConnection.findUnique({
    where: {
      userId_provider: {
        userId: user.id,
        provider: 'GOOGLE',
      },
    },
    select: {
      refreshToken: true,
    },
  })

  if (body.deleteEvents) {
    const syncedEvents = await prisma.appointmentCalendarEvent.findMany({
      where: {
        userId: user.id,
        status: 'SYNCED',
        externalEventId: { not: null },
        appointment: {
          startTime: { gt: new Date() },
          status: { notIn: ['CANCELLED', 'CANCELED', 'DENIED'] },
        },
      },
      select: { appointmentId: true },
      orderBy: { appointmentId: 'asc' },
    })

    for (const appointmentId of new Set(syncedEvents.map((row) => row.appointmentId))) {
      try {
        await syncAppointmentDelete(appointmentId, {
          userId: user.id,
          propagateErrors: true,
        })
      } catch (error) {
        console.warn('[GoogleCalendar] Event deletion failed during disconnect', {
          appointmentId,
          errorType: error instanceof Error ? error.name : 'unknown',
        })
      }
    }
  }

  if (connection) {
    try {
      const refreshToken = decryptToken(connection.refreshToken)
      const revokeResponse = await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ token: refreshToken }),
      })
      if (!revokeResponse.ok) {
        console.warn('[GoogleCalendar] Token revocation failed during disconnect', {
          userId: user.id,
          statusCode: revokeResponse.status,
        })
      }
    } catch (error) {
      console.warn('[GoogleCalendar] Token revocation failed during disconnect', {
        userId: user.id,
        errorType: error instanceof Error ? error.name : 'unknown',
      })
    }

    await prisma.calendarConnection.delete({
      where: {
        userId_provider: {
          userId: user.id,
          provider: 'GOOGLE',
        },
      },
      select: { id: true },
    })
  }

  await prisma.appointmentCalendarEvent.deleteMany({
    where: { userId: user.id },
  })

  return { disconnected: true }
})
