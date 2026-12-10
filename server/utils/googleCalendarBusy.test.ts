import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./googleCalendarSync', () => ({
  getActiveCalendarAuth: vi.fn(async () => ({ accessToken: 'token', calendarId: 'primary' })),
}))
vi.mock('./clinician-access', () => ({ getAssignedClinicianUserId: vi.fn() }))
vi.mock('./prisma', () => ({ prisma: {} }))

import { getGoogleCalendarBusyIntervals } from './googleCalendarBusy'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('getGoogleCalendarBusyIntervals', () => {
  it('follows nextPageToken and reads all-day events in clinic time', async () => {
    const pages = [
      {
        items: [{ start: { date: '2026-12-10' }, end: { date: '2026-12-11' } }],
        nextPageToken: 'p2',
      },
      {
        items: [
          {
            start: { dateTime: '2026-12-12T15:00:00Z' },
            end: { dateTime: '2026-12-12T16:00:00Z' },
          },
        ],
      },
    ]
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(pages.shift())))
    vi.stubGlobal('fetch', fetchMock)

    const result = await getGoogleCalendarBusyIntervals(
      'clin-1',
      new Date('2026-12-01T00:00:00Z'),
      new Date('2026-12-31T00:00:00Z'),
      { skipCache: true }
    )

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(String((fetchMock.mock.calls[1] as unknown[])[0])).toContain('pageToken=p2')
    expect(result.degraded).toBe(false)
    // Dec 10 all day in America/Chicago (UTC-6) is 06:00Z to 06:00Z next day, not midnight UTC.
    expect(result.intervals.map((i) => [i.start.toISOString(), i.end.toISOString()])).toEqual([
      ['2026-12-10T06:00:00.000Z', '2026-12-11T06:00:00.000Z'],
      ['2026-12-12T15:00:00.000Z', '2026-12-12T16:00:00.000Z'],
    ])
  })
})
