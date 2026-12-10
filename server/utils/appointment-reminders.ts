import { prisma } from './prisma'
import { formatClinicTime, isClinicQuietHours } from './clinic-time'
import { emailUsers, notifyUser, resolveAppointmentRecipients } from './notifications'

/** How long before the session the reminder goes out (#118 suggests 24h). */
export const REMINDER_LEAD_MS = 24 * 60 * 60 * 1000

/**
 * Send reminders for appointments starting in the next 24h that haven't
 * been reminded yet. Safe to call over and over: each appointment is
 * "claimed" by setting remindedAt before anything is sent.
 * Returns how many appointments were reminded.
 *
 * Quiet hours (#187): between 11 PM and 6 AM clinic time nothing is sent or
 * claimed, so anything that came due overnight goes out at the first check
 * after 6 AM. A session that starts before that check is past the window by
 * then and gets no reminder; the client already had the "booked" notice.
 */
export async function sendDueReminders(now: Date = new Date()): Promise<number> {
  if (isClinicQuietHours(now)) return 0

  const windowEnd = new Date(now.getTime() + REMINDER_LEAD_MS)

  const due = await prisma.appointment.findMany({
    where: {
      remindedAt: null,
      startTime: { gt: now, lte: windowEnd },
    },
    select: { id: true, clientId: true, startTime: true },
    orderBy: { startTime: 'asc' },
  })

  let sent = 0
  for (const appt of due) {
    // Claim it. Only works if remindedAt is still null.
    const claim = await prisma.appointment.updateMany({
      where: { id: appt.id, remindedAt: null },
      data: { remindedAt: now },
    })
    if (claim.count === 0) continue // already sent by another run

    try {
      const recipients = await resolveAppointmentRecipients(appt.clientId)
      const title = 'Session reminder'
      const message = `Reminder: you have a session on ${formatClinicTime(appt.startTime)}.`

      for (const userId of recipients) {
        await notifyUser({
          userId,
          type: 'APPOINTMENT_REMINDER',
          title,
          message,
          appointmentId: appt.id,
        })
      }
      await emailUsers(recipients, {
        subject: title,
        intro: message,
        closing: 'Sign in to the portal and open Calendar for details.',
      })
      sent++
    } catch (err) {
      // Log the id only, never names or times (those are PHI).
      console.error(`[reminders] failed for appointment ${appt.id}`, err)
    }
  }

  return sent
}
