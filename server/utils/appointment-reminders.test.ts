import { describe, it, expect, vi, beforeEach } from 'vitest'

// The real prisma client needs a live DATABASE_URL, so the db and the
// notification helpers are mocked. These tests check the reminder logic only.
vi.mock('./prisma', () => ({
  prisma: {
    appointment: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}))

vi.mock('./notifications', () => ({
  notifyUser: vi.fn(),
  emailUsers: vi.fn(),
  resolveAppointmentRecipients: vi.fn(),
}))

import { prisma } from './prisma'
import { emailUsers, notifyUser, resolveAppointmentRecipients } from './notifications'
import { sendDueReminders, REMINDER_LEAD_MS } from './appointment-reminders'

type Mock = ReturnType<typeof vi.fn>
const findMany = prisma.appointment.findMany as unknown as Mock
const updateMany = prisma.appointment.updateMany as unknown as Mock
const notify = notifyUser as unknown as Mock
const email = emailUsers as unknown as Mock
const recipients = resolveAppointmentRecipients as unknown as Mock

const NOW = new Date('2026-10-15T12:00:00Z')

function appt(id: string, hoursFromNow: number, clientId = 'client-1') {
  return { id, clientId, startTime: new Date(NOW.getTime() + hoursFromNow * 3600_000) }
}

beforeEach(() => {
  vi.clearAllMocks()
  updateMany.mockResolvedValue({ count: 1 })
  recipients.mockResolvedValue(['client-1', 'clinician-1'])
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('sendDueReminders', () => {
  it('only looks for un-reminded appointments starting in the next 24h', async () => {
    findMany.mockResolvedValue([])
    await sendDueReminders(NOW)

    const where = findMany.mock.calls[0]?.[0].where
    expect(where.remindedAt).toBeNull()
    expect(where.startTime.gt).toEqual(NOW)
    expect(where.startTime.lte).toEqual(new Date(NOW.getTime() + REMINDER_LEAD_MS))
  })

  it('reminds the client and the assigned clinician, in-app and by email', async () => {
    findMany.mockResolvedValue([appt('a1', 20)])

    const sent = await sendDueReminders(NOW)

    expect(sent).toBe(1)
    expect(recipients).toHaveBeenCalledWith('client-1')
    expect(notify).toHaveBeenCalledTimes(2)
    expect(notify.mock.calls.map((c) => c[0]?.userId)).toEqual(['client-1', 'clinician-1'])
    expect(notify.mock.calls[0]?.[0]).toMatchObject({
      type: 'APPOINTMENT_REMINDER',
      appointmentId: 'a1',
    })
    // 2026-10-16T08:00Z is 3:00 AM in clinic time (CDT), not the server's zone.
    expect(notify.mock.calls[0]?.[0].message).toBe(
      'Reminder: you have a session on Oct 16, 2026, 3:00 AM.'
    )
    expect(email).toHaveBeenCalledWith(['client-1', 'clinician-1'], expect.any(Object))
  })

  it('claims each appointment before sending, so it is only reminded once', async () => {
    findMany.mockResolvedValue([appt('a1', 20)])
    await sendDueReminders(NOW)

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'a1', remindedAt: null },
      data: { remindedAt: NOW },
    })
    const claimOrder = updateMany.mock.invocationCallOrder[0]
    const firstNotifyOrder = notify.mock.invocationCallOrder[0]
    expect(firstNotifyOrder).toBeDefined()
    expect(claimOrder).toBeLessThan(firstNotifyOrder as number)
  })

  it('skips an appointment another check already claimed (no duplicates)', async () => {
    findMany.mockResolvedValue([appt('a1', 20)])
    updateMany.mockResolvedValue({ count: 0 })

    const sent = await sendDueReminders(NOW)

    expect(sent).toBe(0)
    expect(notify).not.toHaveBeenCalled()
    expect(email).not.toHaveBeenCalled()
  })

  it('sends one reminder per occurrence of a recurring series', async () => {
    findMany.mockResolvedValue([appt('s1', 2), appt('s2', 23)])

    const sent = await sendDueReminders(NOW)

    expect(sent).toBe(2)
    expect(notify.mock.calls.map((c) => c[0].appointmentId)).toEqual(['s1', 's1', 's2', 's2'])
  })

  describe('quiet hours (11 PM to 6 AM clinic time)', () => {
    // October 2026 is CDT (UTC-5), so clinic wall time = UTC - 5h.
    it.each([
      ['10:59 PM', '2026-10-16T03:59:00Z', 1],
      ['11:00 PM', '2026-10-16T04:00:00Z', 0],
      ['5:59 AM', '2026-10-16T10:59:00Z', 0],
      ['6:00 AM', '2026-10-16T11:00:00Z', 1],
    ])('at %s sends %i', async (_label, iso, expected) => {
      const now = new Date(iso)
      findMany.mockResolvedValue([
        { id: 'a1', clientId: 'client-1', startTime: new Date(now.getTime() + 3 * 3600_000) },
      ])

      const sent = await sendDueReminders(now)

      expect(sent).toBe(expected)
      if (expected === 0) {
        // Held, not dropped: nothing is claimed, so the 6 AM check still finds it.
        expect(findMany).not.toHaveBeenCalled()
        expect(updateMany).not.toHaveBeenCalled()
        expect(notify).not.toHaveBeenCalled()
        expect(email).not.toHaveBeenCalled()
      }
    })

    it('sends a reminder held overnight at the first check after 6 AM', async () => {
      // Session at 9 AM; its reminder came due at 9 AM the day before, but
      // say it was booked at 11:30 PM. The 6:00 AM check picks it up.
      const sixAm = new Date('2026-10-16T11:00:00Z')
      const nineAm = new Date('2026-10-16T14:00:00Z')
      findMany.mockResolvedValue([{ id: 'late', clientId: 'client-1', startTime: nineAm }])

      await expect(sendDueReminders(new Date('2026-10-16T04:30:00Z'))).resolves.toBe(0)
      await expect(sendDueReminders(sixAm)).resolves.toBe(1)
      expect(notify.mock.calls.every((c) => c[0].appointmentId === 'late')).toBe(true)
    })
  })

  it('keeps going when one appointment fails, and logs no PHI', async () => {
    findMany.mockResolvedValue([appt('bad', 5), appt('good', 6)])
    recipients.mockRejectedValueOnce(new Error('boom'))

    const sent = await sendDueReminders(NOW)

    expect(sent).toBe(1)
    expect(notify.mock.calls.every((c) => c[0].appointmentId === 'good')).toBe(true)
    const logged = (console.error as unknown as Mock).mock.calls[0]?.[0] as string
    expect(logged).toContain('bad')
    expect(logged).not.toContain('client-1')
  })
})
