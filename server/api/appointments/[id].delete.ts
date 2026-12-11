import { requireStaff } from '../../utils/guard'
import { assertStaffCanAccessClient } from '../../utils/clinician-access'
import { prisma } from '../../utils/prisma'
import { syncAppointmentDelete } from '../../utils/googleCalendarSync'
import { createError, defineEventHandler, getRouterParam, readBody } from 'h3'
import { notifyUser, resolveAppointmentRecipients } from '../../utils/notifications'
import { sendAppointmentEmails } from '~~/server/utils/appointment-emails'
import { formatClinicTime } from '../../utils/clinic-time'
import { reopenSlotsForCancelledAppointments } from '../../utils/availability-slots'

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id')
  // The calendar always sends a body; other callers may not.
  const { type, startTime } = (await readBody(event)) ?? {}

  if (!id) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Missing appointment id',
    })
  }

  requireStaff(event)

  const existing = await prisma.appointment.findUnique({
    where: { id },
    select: {
      clientId: true,
      seriesId: true,
      startTime: true,
    },
  })

  if (!existing) {
    throw createError({
      statusCode: 404,
      statusMessage: 'Appointment not found',
    })
  }

  await assertStaffCanAccessClient(event, existing.clientId)

  // Scope series deletes to the series of the appointment we just authorized.
  // Never trust a seriesId from the body: it could belong to another client.
  const seriesId = existing.seriesId

  // Work out which appointments this cancel covers.
  let toDelete: { id: string }[] = []
  if (type === 'ONE' || !seriesId) {
    toDelete = [{ id }]
  } else if (type === 'ALL') {
    toDelete = await prisma.appointment.findMany({ where: { seriesId }, select: { id: true } })
  } else if (type === 'FUTURE') {
    const from = new Date(startTime)
    if (Number.isNaN(from.getTime())) {
      throw createError({ statusCode: 400, statusMessage: 'A valid startTime is required' })
    }
    toDelete = await prisma.appointment.findMany({
      where: { seriesId, startTime: { gte: from } },
      select: { id: true },
    })
  }
  const ids = toDelete.map((appt) => appt.id)

  for (const appointmentId of ids) {
    await syncAppointmentDelete(appointmentId)
  }

  // Reopen any open-slot bookings in the same transaction as the delete.
  const deletedCount = await prisma.$transaction(async (tx) => {
    await reopenSlotsForCancelledAppointments(tx, ids)
    const result = await tx.appointment.deleteMany({ where: { id: { in: ids } } })
    return result.count
  })

  // Notify after the delete succeeds. No appointmentId: the row no longer exists.
  try {
    if (deletedCount > 0) {
      const when = formatClinicTime(existing.startTime)
      const isSeries = deletedCount > 1

      const title = isSeries ? 'Recurring sessions cancelled' : 'Session cancelled'
      const message = isSeries
        ? `${deletedCount} sessions in a recurring series were cancelled.`
        : `The session on ${when} was cancelled.`

      const recipients = await resolveAppointmentRecipients(existing.clientId)
      for (const userId of recipients) {
        await notifyUser({
          userId,
          type: 'APPOINTMENT_CANCELLED',
          title,
          message,
        })
      }
      await sendAppointmentEmails(recipients, {
        kind: 'CANCELLED',
        clientUserId: existing.clientId,
        when,
        count: deletedCount,
      })
    }
  } catch (err) {
    console.error('[appointments] cancel notification failed', err)
  }

  return { success: true }
})
