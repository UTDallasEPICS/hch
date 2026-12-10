import { getAssignedClinicianUserId } from './clinician-access'
import { prisma } from './prisma'
import { getValidAccessToken, CalendarAuthError } from './google-calendar'

const APP_SOURCE = 'hope-cope-heal'
const GOOGLE_CALENDAR_API = 'https://www.googleapis.com/calendar/v3'
const GOOGLE_FETCH_TIMEOUT_MS = 8000

export interface AppointmentSyncOptions {
  userId?: string
  propagateErrors?: boolean
}

/**
 * Resolves an ACTIVE Google Calendar connection and valid access token for a user.
 */
export async function getActiveCalendarAuth(
  userId: string
): Promise<{ accessToken: string; calendarId: string } | null> {
  const connection = await prisma.calendarConnection.findUnique({
    where: {
      userId_provider: {
        userId,
        provider: 'GOOGLE',
      },
    },
    select: {
      status: true,
      calendarId: true,
    },
  })

  if (!connection || connection.status !== 'ACTIVE') {
    return null
  }

  const accessToken = await getValidAccessToken(userId)
  return { accessToken, calendarId: connection.calendarId || 'primary' }
}

function buildSanitizedEventPayload(appointment: {
  id: string
  startTime: Date
  endTime: Date
  videoJoinUrl: string | null
  availabilitySlot?: { location: string } | null
}) {
  const location = appointment.availabilitySlot?.location || undefined
  const videoUrl = appointment.videoJoinUrl || undefined

  return {
    summary: 'Appointment',
    description: videoUrl ? `Video Link: ${videoUrl}` : undefined,
    location: location || videoUrl || undefined,
    start: {
      dateTime: appointment.startTime.toISOString(),
    },
    end: {
      dateTime: appointment.endTime.toISOString(),
    },
    reminders: {
      useDefault: false,
      overrides: [
        { method: 'popup', minutes: 1440 }, // 24 hours before
        { method: 'popup', minutes: 60 }, // 1 hour before
      ],
    },
    extendedProperties: {
      private: {
        appSource: APP_SOURCE,
        appointmentId: appointment.id,
      },
    },
  }
}

/**
 * CREATE or UPDATE handler.
 * Mirrors an appointment onto each connected participant's Google Calendar.
 * Never throws—records FAILED with lastError and moves on.
 */
export async function syncAppointmentUpsert(
  appointmentId: string,
  options: AppointmentSyncOptions = {}
): Promise<void> {
  try {
    const appointment = await prisma.appointment.findUnique({
      where: { id: appointmentId },
      include: {
        availabilitySlot: {
          select: { location: true },
        },
      },
    })

    if (!appointment) return

    if (
      appointment.status === 'CANCELLED' ||
      appointment.status === 'CANCELED' ||
      appointment.status === 'DENIED'
    ) {
      await syncAppointmentDelete(appointmentId, options)
      return
    }

    // The client and their assigned clinician (adminId is whoever booked it, which can be
    // an admin); fall back to the booker only when the client has no clinician.
    const clinicianId =
      (await getAssignedClinicianUserId(appointment.clientId)) ?? appointment.adminId
    const participantIds = Array.from(new Set([appointment.clientId, clinicianId])).filter(
      (userId) => !options.userId || userId === options.userId
    )
    const payload = buildSanitizedEventPayload(appointment)

    for (const userId of participantIds) {
      const auth = await getActiveCalendarAuth(userId)
      if (!auth) continue // Skip participants with no ACTIVE connection

      const syncRecord = await prisma.appointmentCalendarEvent.upsert({
        where: {
          appointmentId_userId: { appointmentId, userId },
        },
        create: {
          appointmentId,
          userId,
          calendarId: auth.calendarId,
          status: 'PENDING',
          attempts: 1,
        },
        update: {
          status: 'PENDING',
          attempts: { increment: 1 },
        },
      })

      try {
        const isUpdate = Boolean(syncRecord.externalEventId)
        const url = isUpdate
          ? `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(syncRecord.calendarId)}/events/${encodeURIComponent(syncRecord.externalEventId!)}`
          : `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(auth.calendarId)}/events`

        const res = await fetch(url, {
          signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS),
          method: isUpdate ? 'PATCH' : 'POST',
          headers: {
            Authorization: `Bearer ${auth.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        })

        if (!res.ok) {
          const errText = await res.text()
          throw new Error(`Google Calendar API ${res.status}: ${errText}`)
        }

        const googleEvent = await res.json()

        await prisma.appointmentCalendarEvent.update({
          where: { id: syncRecord.id },
          data: {
            externalEventId: googleEvent.id,
            status: 'SYNCED',
            attempts: 0,
            lastError: null,
          },
        })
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
      } catch (err: any) {
        await prisma.appointmentCalendarEvent.update({
          where: { id: syncRecord.id },
          data: {
            status: 'FAILED',
            lastError: err?.message || 'Failed to sync Google Calendar event',
          },
        })
      }
    }
  } catch (outerErr) {
    if (options.propagateErrors && outerErr instanceof CalendarAuthError) {
      throw outerErr
    }
    console.error('[GoogleCalendarSync] Upsert failed unexpectedly:', outerErr)
  }
}

/**
 * DELETE handler.
 * Removes the synced event from each connected participant's Google Calendar.
 * Must be called BEFORE `prisma.appointment.delete()` if hard-deleting the row.
 */
export async function syncAppointmentDelete(
  appointmentId: string,
  options: AppointmentSyncOptions = {}
): Promise<void> {
  try {
    const syncRecords = await prisma.appointmentCalendarEvent.findMany({
      where: {
        appointmentId,
        ...(options.userId ? { userId: options.userId } : {}),
      },
      select: {
        id: true,
        userId: true,
        calendarId: true,
        externalEventId: true,
      },
    })

    for (const record of syncRecords) {
      if (!record.externalEventId) {
        await prisma.appointmentCalendarEvent.delete({ where: { id: record.id } })
        continue
      }

      const auth = await getActiveCalendarAuth(record.userId)
      if (!auth) continue // Skip participants with no ACTIVE connection

      try {
        const url = `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(record.calendarId)}/events/${encodeURIComponent(record.externalEventId)}`
        const res = await fetch(url, {
          signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS),
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${auth.accessToken}`,
          },
        })

        if (!res.ok && res.status !== 404 && res.status !== 410) {
          const errText = await res.text()
          throw new Error(`Google Calendar API ${res.status}: ${errText}`)
        }

        await prisma.appointmentCalendarEvent.delete({
          where: { id: record.id },
        })
        await prisma.calendarConnection.update({
          where: {
            userId_provider: {
              userId: record.userId,
              provider: 'GOOGLE',
            },
          },
          data: { lastSyncedAt: new Date() },
          select: { id: true },
        })
      } catch (err: any) {
        await prisma.appointmentCalendarEvent.update({
          where: { id: record.id },
          data: {
            status: 'FAILED',
            attempts: { increment: 1 },
            lastError: err?.message || 'Failed to delete Google Calendar event',
          },
        })
        if (options.propagateErrors) {
          throw err
        }
      }
    }
  } catch (outerErr) {
    if (options.propagateErrors) {
      throw outerErr
    }
    console.error('[GoogleCalendarSync] Delete failed unexpectedly:', outerErr)
  }
}
