import { requireUser } from '../../utils/guard'
import { defineEventHandler, getHeaders, createError, getQuery } from 'h3'
import { isAppointmentTableMissingError } from '../../utils/is-appointment-table-error'
import { assertCanAccessClient } from '../../utils/clinician-access'
import { prisma } from '../../utils/prisma'
import { getGoogleCalendarBusyIntervals, intervalsOverlap } from '../../utils/googleCalendarBusy'
import type { Prisma } from '../../../prisma/generated/client'

const appointmentInclude = {
  client: {
    select: {
      name: true,
      client: {
        select: {
          clinicianUserId: true,
          clinician: {
            select: { name: true, email: true },
          },
        },
      },
    },
  },
  // Latest progress note's attendance status drives the calendar color (#32).
  sessionNotes: {
    where: { kind: 'PROGRESS' },
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { attendanceStatus: true },
  },
} satisfies Prisma.AppointmentInclude

type AppointmentWithClient = Prisma.AppointmentGetPayload<{
  include: typeof appointmentInclude
}>

export default defineEventHandler(async (event) => {
  const headers = new Headers()

  for (const [k, v] of Object.entries(getHeaders(event))) {
    if (v) headers.set(k, v)
  }

  const user = requireUser(event)
  const userId = user.id

  if (!userId) {
    throw createError({ statusCode: 403 })
  }

  const dbUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true },
  })

  if (!dbUser) {
    throw createError({ statusCode: 403 })
  }

  const query = getQuery(event)
  const clinicianUserIds =
    event.context.isAdmin && typeof query.clinicianUserId === 'string'
      ? query.clinicianUserId
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean)
      : []
  const hasClinicianUserIdFilter = clinicianUserIds.length > 0
  const clientIds =
    typeof query.clientId === 'string'
      ? query.clientId
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean)
      : []
  const hasClientIdFilter = clientIds.length > 0
  for (const clientId of clientIds) {
    await assertCanAccessClient(event, clientId)
  }

  let appointments: AppointmentWithClient[] = []

  try {
    if (event.context.isAdmin) {
      appointments = await prisma.appointment.findMany({
        where: {
          ...(hasClientIdFilter ? { clientId: { in: clientIds } } : {}),
          ...(hasClinicianUserIdFilter
            ? {
                client: {
                  client: {
                    clinicianUserId: { in: clinicianUserIds },
                  },
                },
              }
            : {}),
        },
        include: appointmentInclude,
      })
    } else if (event.context.isClinician) {
      // CLINICIAN → only appointments whose client is assigned to them
      appointments = await prisma.appointment.findMany({
        where: {
          ...(hasClientIdFilter ? { clientId: { in: clientIds } } : {}),
          client: {
            client: { clinicianUserId: userId },
          },
        },
        include: appointmentInclude,
      })
    } else {
      appointments = await prisma.appointment.findMany({
        where: {
          clientId: hasClientIdFilter ? { in: clientIds } : userId,
        },
        include: appointmentInclude,
      })
    }
  } catch (e: unknown) {
    if (isAppointmentTableMissingError(e)) {
      appointments = []
    } else {
      throw e
    }
  }

  // Compute external Google Calendar conflict flags for staff/clinician views
  const conflictMap = new Map<string, boolean>()
  const shouldCheckConflicts = (event.context.isAdmin || event.context.isClinician) && appointments.length > 0

  if (shouldCheckConflicts) {
    let minStart: Date | null = null
    let maxEnd: Date | null = null
    const clinicianIdsToCheck = new Set<string>()

    for (const a of appointments) {
      const s = new Date(a.startTime)
      const e = new Date(a.endTime)
      if (!minStart || s < minStart) minStart = s
      if (!maxEnd || e > maxEnd) maxEnd = e

      const cId = a.client.client?.clinicianUserId || (event.context.isClinician ? userId : null)
      if (cId) clinicianIdsToCheck.add(cId)
    }

    if (minStart && maxEnd && clinicianIdsToCheck.size > 0) {
      const busyByClinician = new Map<string, Array<{ start: Date; end: Date }>>()

      await Promise.all(
        Array.from(clinicianIdsToCheck).map(async (cId) => {
          const result = await getGoogleCalendarBusyIntervals(cId, minStart!, maxEnd!)
          if (!result.degraded) {
            busyByClinician.set(cId, result.intervals)
          }
        })
      )

      for (const a of appointments) {
        const cId = a.client.client?.clinicianUserId || (event.context.isClinician ? userId : null)
        if (!cId) {
          conflictMap.set(a.id, false)
          continue
        }
        const intervals = busyByClinician.get(cId) ?? []
        const aStart = new Date(a.startTime)
        const aEnd = new Date(a.endTime)
        const overlaps = intervals.some((b) => intervalsOverlap(aStart, aEnd, b.start, b.end))
        conflictMap.set(a.id, overlaps)
      }
    }
  }

  return appointments.map((a) => ({
    id: a.id,
    clientId: a.clientId,
    title: a.title,
    sessionName: a.sessionName,
    sessionNumber: a.sessionNumber,
    start: a.startTime,
    end: a.endTime,
    clientName: a.client.name,
    description: a.description,
    status: a.status,
    seriesId: a.seriesId,
    recurrence: a.recurrence,
    videoProvider: a.videoProvider,
    videoJoinUrl: a.videoJoinUrl,
    attendanceStatus: a.sessionNotes[0]?.attendanceStatus ?? null,
    assignedClinicianName:
      a.client.client?.clinician?.name ?? a.client.client?.clinician?.email ?? null,
    hasCalendarConflict: conflictMap.get(a.id) ?? false,
  }))
})