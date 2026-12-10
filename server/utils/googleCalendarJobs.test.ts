import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  calendarConnectionFindMany: vi.fn(),
  calendarConnectionFindUnique: vi.fn(),
  calendarConnectionUpdate: vi.fn(),
  appointmentFindMany: vi.fn(),
  calendarEventFindMany: vi.fn(),
  calendarEventFindUnique: vi.fn(),
  calendarEventUpdate: vi.fn(),
  calendarEventCreateMany: vi.fn(),
  getActiveCalendarAuth: vi.fn(),
  syncAppointmentUpsert: vi.fn(),
  getGoogleCalendarBusyIntervals: vi.fn(),
  getValidAccessToken: vi.fn(),
}))

vi.mock('./prisma', () => ({
  prisma: {
    calendarConnection: {
      findMany: mocks.calendarConnectionFindMany,
      findUnique: mocks.calendarConnectionFindUnique,
      update: mocks.calendarConnectionUpdate,
    },
    appointment: {
      findMany: mocks.appointmentFindMany,
    },
    appointmentCalendarEvent: {
      findMany: mocks.calendarEventFindMany,
      findUnique: mocks.calendarEventFindUnique,
      update: mocks.calendarEventUpdate,
      createMany: mocks.calendarEventCreateMany,
    },
    user: {
      findMany: vi.fn(),
    },
  },
}))

vi.mock('./googleCalendarSync', () => ({
  getActiveCalendarAuth: mocks.getActiveCalendarAuth,
  syncAppointmentUpsert: mocks.syncAppointmentUpsert,
}))

vi.mock('./googleCalendarBusy', () => ({
  getGoogleCalendarBusyIntervals: mocks.getGoogleCalendarBusyIntervals,
}))

import { CalendarAuthError } from './google-calendar'
import { retryFailedSyncs } from './googleCalendarJobs'

const retryRow = {
  id: 'event-1',
  appointmentId: 'appointment-1',
  userId: 'user-1',
  status: 'PENDING' as const,
  attempts: 0,
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
}

describe('retryFailedSyncs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.calendarConnectionFindMany.mockResolvedValue([])
    mocks.calendarConnectionFindUnique.mockResolvedValue({
      status: 'ACTIVE',
      tokenExpiresAt: new Date(Date.now() + 10 * 60_000),
    })
    mocks.calendarConnectionUpdate.mockResolvedValue({ id: 'connection-1' })
    mocks.calendarEventFindMany.mockResolvedValueOnce([retryRow]).mockResolvedValue([])
    mocks.calendarEventFindUnique.mockResolvedValue({
      status: 'SYNCED',
      attempts: 0,
    })
    mocks.calendarEventUpdate.mockResolvedValue({ id: retryRow.id })
    mocks.getActiveCalendarAuth.mockResolvedValue({
      accessToken: 'not-logged',
      calendarId: 'primary',
    })
    mocks.syncAppointmentUpsert.mockResolvedValue(undefined)
  })

  it('uses the existing per-user sync handler and records successful syncs', async () => {
    const result = await retryFailedSyncs()

    expect(mocks.syncAppointmentUpsert).toHaveBeenCalledWith(retryRow.appointmentId, {
      userId: retryRow.userId,
      propagateErrors: true,
    })
    expect(result).toEqual({ processed: 1, synced: 1, failed: 0 })
    expect(mocks.calendarConnectionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastSyncedAt: expect.any(Date) }),
        select: { id: true },
      })
    )
  })

  it('pauses that user on a typed reconnect error without counting a failed attempt', async () => {
    mocks.getActiveCalendarAuth.mockRejectedValue(
      new CalendarAuthError('NEEDS_RECONNECT', 'Reconnect required')
    )

    const result = await retryFailedSyncs()

    expect(result).toEqual({ processed: 0, synced: 0, failed: 0 })
    expect(mocks.syncAppointmentUpsert).not.toHaveBeenCalled()
    expect(mocks.calendarEventUpdate).not.toHaveBeenCalled()
  })

  it('does not retry a failed row before its exponential backoff expires', async () => {
    mocks.calendarEventFindMany
      .mockReset()
      .mockResolvedValueOnce([
        {
          ...retryRow,
          status: 'FAILED',
          attempts: 2,
          updatedAt: new Date(),
        },
      ])
      .mockResolvedValue([])

    const result = await retryFailedSyncs()

    expect(result).toEqual({ processed: 0, synced: 0, failed: 0 })
    expect(mocks.syncAppointmentUpsert).not.toHaveBeenCalled()
  })
})
