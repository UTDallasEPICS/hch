import { prisma } from '../../utils/prisma'
import { requireStaff } from '../../utils/guard'
import { assertStaffCanAccessClient } from '../../utils/clinician-access'
import { normalizeVideoJoinUrl, parseVideoProviderInput } from '../../utils/video-conference'
import { defineEventHandler, getRouterParam, readBody, createError } from 'h3'
import type { VideoConferenceProvider } from '../../../prisma/generated/enums'
import { MAX_RECURRING_OCCURRENCES } from '../../utils/appointment-constants'
import { syncAppointmentUpsert, syncAppointmentDelete } from '../../utils/googleCalendarSync'
import { notifyUser, resolveAppointmentRecipients } from '../../utils/notifications'
import { sendAppointmentEmails } from '~~/server/utils/appointment-emails'
import { addClinicTime, clinicDateTime, formatClinicTime } from '../../utils/clinic-time'
import { recordSessionLogForAppointments } from '../../utils/session-log'

function sanitizeNamePart(part: string | null | undefined) {
  const normalized = (part ?? '').trim().replace(/\s+/g, '_')
  return normalized.replace(/[^A-Za-z0-9_]/g, '')
}

function deriveSessionName(fullName: string | null | undefined, sessionNumber: number) {
  const raw = (fullName ?? '').trim()
  const pieces = raw.split(/\s+/).filter(Boolean)

  const first = sanitizeNamePart(pieces[0] ?? 'Client') || 'Client'
  const last = sanitizeNamePart(pieces.slice(1).join('_') || 'Unknown') || 'Unknown'

  return `${first}_${last}_${String(sessionNumber).padStart(2, '0')}`
}

function nextAvailableNumber(used: number[]) {
  const usedSet = new Set(used.filter((n) => Number.isInteger(n) && n > 0))
  let candidate = 1
  while (usedSet.has(candidate)) candidate += 1
  return candidate
}

function addRecurrenceStep(base: Date, recurrence: string, step: number) {
  // Step in clinic time so a weekly 2pm session stays at 2pm across DST (#126)
  if (recurrence === 'DAILY') return addClinicTime(base, { days: step })
  if (recurrence === 'WEEKLY') return addClinicTime(base, { days: step * 7 })
  if (recurrence === 'MONTHLY') return addClinicTime(base, { months: step })
  return new Date(base)
}

function getOccurrencesUntilEndDate(
  start: Date,
  recurrence: string,
  recurrenceEndDate: string | null
) {
  if (!recurrenceEndDate || recurrence === 'NONE') return null
  const endBoundary = clinicDateTime(recurrenceEndDate, '23:59:59.999')
  if (Number.isNaN(endBoundary.getTime()) || endBoundary < start) return 0
  let count = 0
  for (let i = 0; i < MAX_RECURRING_OCCURRENCES; i += 1) {
    const nextStart = addRecurrenceStep(start, recurrence, i)
    if (nextStart > endBoundary) break
    count += 1
  }
  return count
}

export default defineEventHandler(async (event) => {
  const user = requireStaff(event)

  try {
    const id = getRouterParam(event, 'id')
    if (!id) {
      throw createError({
        statusCode: 400,
        statusMessage: 'Missing ID',
      })
    }

    const body = await readBody(event)

    const {
      type,
      startTime,
      startTimeOfDay,
      description,
      date,
      endTime,
      recurrence,
      recurrenceEndDate,
      videoProvider,
      videoJoinUrl,
    } = body

    const normalizedStartTimeOfDay =
      typeof startTimeOfDay === 'string'
        ? startTimeOfDay
        : typeof startTime === 'string' && /^\d{2}:\d{2}/.test(startTime)
          ? startTime
          : ''

    if (!date || !normalizedStartTimeOfDay || !endTime) {
      throw createError({
        statusCode: 400,
        statusMessage: 'Missing required date/time fields',
      })
    }

    const recurrenceInput = typeof recurrence === 'string' ? recurrence.trim() : ''
    const normalizedRecurrence = ['DAILY', 'WEEKLY', 'MONTHLY'].includes(recurrenceInput)
      ? recurrenceInput
      : 'NONE'

    const startTimeDate = clinicDateTime(date, normalizedStartTimeOfDay)
    const endTimeDate = clinicDateTime(date, endTime)
    if (
      Number.isNaN(startTimeDate.getTime()) ||
      Number.isNaN(endTimeDate.getTime()) ||
      endTimeDate <= startTimeDate
    ) {
      throw createError({
        statusCode: 400,
        statusMessage: 'Invalid time range',
      })
    }

    const existing = await prisma.appointment.findUnique({
      where: { id },
      select: {
        id: true,
        clientId: true,
        adminId: true,
        seriesId: true,
        status: true,
        title: true,
        sessionName: true,
        sessionNumber: true,
        videoProvider: true,
        videoJoinUrl: true,
        startTime: true,
        endTime: true,
      },
    })

    if (!existing) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Appointment not found',
      })
    }

    await assertStaffCanAccessClient(event, existing.clientId)

    // Scope series edits to the series of the appointment we just authorized.
    // Never trust a seriesId from the body: it could belong to another client.
    const seriesId = existing.seriesId
    // REQ-F-11: remember the series before edits, since recurrence NONE detaches it (seriesId: null).
    const seriesIdsBefore = seriesId
      ? (await prisma.appointment.findMany({ where: { seriesId }, select: { id: true } })).map(
          (a) => a.id
        )
      : []

    const parsedProvider =
      videoProvider !== undefined
        ? (parseVideoProviderInput(videoProvider) as VideoConferenceProvider | null)
        : undefined

    const parsedJoin = videoJoinUrl !== undefined ? normalizeVideoJoinUrl(videoJoinUrl) : undefined

    const rawJoinInput = typeof videoJoinUrl === 'string' ? videoJoinUrl.trim() : ''

    if (videoJoinUrl !== undefined && rawJoinInput && !parsedJoin) {
      throw createError({
        statusCode: 400,
        statusMessage: 'Enter a valid meeting link starting with http:// or https://',
      })
    }

    const effectiveProvider = parsedProvider !== undefined ? parsedProvider : existing.videoProvider

    const effectiveJoin = parsedJoin !== undefined ? parsedJoin : existing.videoJoinUrl

    if (effectiveJoin && !effectiveProvider) {
      throw createError({
        statusCode: 400,
        statusMessage: 'Choose a video provider when adding a join link',
      })
    }

    const updateDataBase = {
      description,
      recurrence: normalizedRecurrence,
      ...(parsedProvider !== undefined && {
        videoProvider: parsedProvider,
      }),
      ...(parsedJoin !== undefined && {
        videoJoinUrl: parsedJoin,
      }),
    }

    // Update only this event
    if (type === 'ONE' || !seriesId) {
      await prisma.appointment.update({
        where: { id },
        data: {
          ...updateDataBase,
          startTime: startTimeDate,
          endTime: endTimeDate,
          ...(existing.startTime.getTime() !== startTimeDate.getTime() && { remindedAt: null }),
          ...(normalizedRecurrence === 'NONE' && {
            seriesId: null,
          }),
        },
      })
    }

    // Update all events in series
    else if (type === 'ALL') {
      const seriesAppointments = await prisma.appointment.findMany({
        where: { seriesId },
        orderBy: { startTime: 'asc' },
        select: { id: true, startTime: true, sessionNumber: true },
      })
      const selectedIndex = seriesAppointments.findIndex((a) => a.id === id)
      const indexOffset = selectedIndex >= 0 ? selectedIndex : 0
      const anchorStart = addRecurrenceStep(startTimeDate, normalizedRecurrence, -indexOffset)
      const durationMs = endTimeDate.getTime() - startTimeDate.getTime()
      const desiredOccurrences =
        getOccurrencesUntilEndDate(anchorStart, normalizedRecurrence, recurrenceEndDate ?? null) ??
        seriesAppointments.length
      const targetCount = Math.max(desiredOccurrences, normalizedRecurrence === 'NONE' ? 1 : 0)
      const toUpdate = seriesAppointments.slice(0, targetCount)
      const toDelete = seriesAppointments.slice(targetCount)

      await prisma.$transaction(
        toUpdate.map((appointment, index) => {
          const nextStart = addRecurrenceStep(anchorStart, normalizedRecurrence, index)
          return prisma.appointment.update({
            where: { id: appointment.id },
            data: {
              ...updateDataBase,
              startTime: nextStart,
              endTime: new Date(nextStart.getTime() + durationMs),
              ...(appointment.startTime.getTime() !== nextStart.getTime() && { remindedAt: null }),
              ...(normalizedRecurrence === 'NONE' && { seriesId: null }),
            },
          })
        })
      )

      if (toDelete.length > 0) {
        for (const appointment of toDelete) {
          await syncAppointmentDelete(appointment.id)
        }
        await prisma.appointment.deleteMany({
          where: {
            id: {
              in: toDelete.map((appointment) => appointment.id),
            },
          },
        })
      }

      if (targetCount > toUpdate.length && normalizedRecurrence !== 'NONE' && seriesId) {
        const additionalCount = targetCount - toUpdate.length
        const [clientUser, existingNumbers] = await Promise.all([
          prisma.user.findUnique({
            where: { id: existing.clientId },
            select: { name: true },
          }),
          prisma.appointment.findMany({
            where: { clientId: existing.clientId },
            select: { sessionNumber: true },
          }),
        ])
        const usedNumbers = existingNumbers.map((a) => a.sessionNumber)
        const baseIndex = toUpdate.length
        const createData = Array.from({ length: additionalCount }, (_, idx) => {
          const nextStart = addRecurrenceStep(anchorStart, normalizedRecurrence, baseIndex + idx)
          const sessionNumber = nextAvailableNumber(usedNumbers)
          usedNumbers.push(sessionNumber)
          const sessionName = deriveSessionName(clientUser?.name, sessionNumber)
          return {
            clientId: existing.clientId,
            adminId: existing.adminId,
            title: sessionName,
            sessionName,
            sessionNumber,
            description: description ?? null,
            startTime: nextStart,
            endTime: new Date(nextStart.getTime() + durationMs),
            status: existing.status,
            seriesId,
            recurrence: normalizedRecurrence,
            videoProvider: parsedProvider !== undefined ? parsedProvider : existing.videoProvider,
            videoJoinUrl: parsedJoin !== undefined ? parsedJoin : existing.videoJoinUrl,
          }
        })
        if (createData.length > 0) {
          await prisma.appointment.createMany({ data: createData })
        }
      }
    }

    // Update this and future events
    else if (type === 'FUTURE') {
      const seriesAppointments = await prisma.appointment.findMany({
        where: {
          seriesId,
          startTime: {
            gte: new Date(startTime),
          },
        },
        orderBy: { startTime: 'asc' },
        select: { id: true, startTime: true },
      })
      const durationMs = endTimeDate.getTime() - startTimeDate.getTime()
      const desiredOccurrences =
        getOccurrencesUntilEndDate(
          startTimeDate,
          normalizedRecurrence,
          recurrenceEndDate ?? null
        ) ?? seriesAppointments.length
      const targetCount = Math.max(desiredOccurrences, normalizedRecurrence === 'NONE' ? 1 : 0)
      const toUpdate = seriesAppointments.slice(0, targetCount)
      const toDelete = seriesAppointments.slice(targetCount)
      await prisma.$transaction(
        toUpdate.map((appointment, index) => {
          const nextStart = addRecurrenceStep(startTimeDate, normalizedRecurrence, index)
          return prisma.appointment.update({
            where: { id: appointment.id },
            data: {
              ...updateDataBase,
              startTime: nextStart,
              endTime: new Date(nextStart.getTime() + durationMs),
              ...(appointment.startTime.getTime() !== nextStart.getTime() && { remindedAt: null }),
              ...(normalizedRecurrence === 'NONE' && { seriesId: null }),
            },
          })
        })
      )

      if (toDelete.length > 0) {
        for (const appointment of toDelete) {
          await syncAppointmentDelete(appointment.id)
        }
        await prisma.appointment.deleteMany({
          where: {
            id: {
              in: toDelete.map((appointment) => appointment.id),
            },
          },
        })
      }

      if (targetCount > toUpdate.length && normalizedRecurrence !== 'NONE' && seriesId) {
        const additionalCount = targetCount - toUpdate.length
        const [clientUser, existingNumbers] = await Promise.all([
          prisma.user.findUnique({
            where: { id: existing.clientId },
            select: { name: true },
          }),
          prisma.appointment.findMany({
            where: { clientId: existing.clientId },
            select: { sessionNumber: true },
          }),
        ])
        const usedNumbers = existingNumbers.map((a) => a.sessionNumber)
        const baseIndex = toUpdate.length
        const createData = Array.from({ length: additionalCount }, (_, idx) => {
          const nextStart = addRecurrenceStep(startTimeDate, normalizedRecurrence, baseIndex + idx)
          const sessionNumber = nextAvailableNumber(usedNumbers)
          usedNumbers.push(sessionNumber)
          const sessionName = deriveSessionName(clientUser?.name, sessionNumber)
          return {
            clientId: existing.clientId,
            adminId: existing.adminId,
            title: sessionName,
            sessionName,
            sessionNumber,
            description: description ?? null,
            startTime: nextStart,
            endTime: new Date(nextStart.getTime() + durationMs),
            status: existing.status,
            seriesId,
            recurrence: normalizedRecurrence,
            videoProvider: parsedProvider !== undefined ? parsedProvider : existing.videoProvider,
            videoJoinUrl: parsedJoin !== undefined ? parsedJoin : existing.videoJoinUrl,
          }
        })
        if (createData.length > 0) {
          await prisma.appointment.createMany({ data: createData })
        }
      }
    }
    // REQ-F-11: moving a session whose note is already signed corrects the logged hours.
    // Always re-check the selected appointment and its whole series (before and after the edit):
    // ALL/FUTURE edits can move siblings even when the selected time is unchanged.
    // Notes whose logged times still match write nothing.
    const seriesIdsAfter = seriesId
      ? (await prisma.appointment.findMany({ where: { seriesId }, select: { id: true } })).map(
          (a) => a.id
        )
      : []
    await recordSessionLogForAppointments(prisma, {
      appointmentIds: [...new Set([id, ...seriesIdsBefore, ...seriesIdsAfter])],
      recordedById: user.id,
      reason: 'Appointment time changed',
    })

    // Google Calendar: push the edited appointment, or the whole series for series edits
    // (including rows detached by recurrence NONE; deleted ones are skipped by the upsert).
    const toSync =
      type === 'ONE' || !seriesId ? [id] : [...new Set([id, ...seriesIdsBefore, ...seriesIdsAfter])]
    for (const apptId of toSync) {
      await syncAppointmentUpsert(apptId)
    }

    // Notify only if the time actually changed (not description/video edits)
    try {
      const timeChanged =
        existing.startTime.getTime() !== startTimeDate.getTime() ||
        existing.endTime.getTime() !== endTimeDate.getTime()

      if (timeChanged) {
        const fmt = formatClinicTime
        const isSeriesEdit = Boolean(seriesId) && (type === 'ALL' || type === 'FUTURE')

        const title = isSeriesEdit ? 'Recurring sessions rescheduled' : 'Session rescheduled'
        const message = isSeriesEdit
          ? `Recurring sessions moved. The session you edited is now ${fmt(startTimeDate)} (was ${fmt(existing.startTime)}).`
          : `Session moved from ${fmt(existing.startTime)} to ${fmt(startTimeDate)}.`

        const recipients = await resolveAppointmentRecipients(existing.clientId)
        for (const userId of recipients) {
          await notifyUser({
            userId,
            type: 'APPOINTMENT_RESCHEDULED',
            title,
            message,
            appointmentId: id,
          })
        }
        await sendAppointmentEmails(recipients, {
          kind: 'RESCHEDULED',
          clientUserId: existing.clientId,
          when: fmt(startTimeDate),
          previousWhen: fmt(existing.startTime),
          series: isSeriesEdit,
        })
      }
    } catch (err) {
      console.error('[appointments] reschedule notification failed', err)
    }
    return { success: true }
  } catch (error: unknown) {
    const err = error as { code?: string; statusCode?: number }

    if (err?.code === 'P2025') {
      throw createError({
        statusCode: 404,
        statusMessage: 'Appointment not found',
      })
    }

    if (error && typeof error === 'object' && 'statusCode' in error) {
      throw error
    }

    console.error('Error updating appointment:', error)

    throw createError({
      statusCode: 500,
      statusMessage: 'Failed to update appointment',
    })
  }
})