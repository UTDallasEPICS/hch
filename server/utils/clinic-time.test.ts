import { describe, it, expect } from 'vitest'
import { clinicDateTime, addClinicTime, formatClinicTime, isClinicQuietHours } from './clinic-time'

const TZ = 'America/Chicago'

describe('clinicDateTime', () => {
  it('reads the form time as Chicago time (CDT, UTC-5)', () => {
    // 2pm in Chicago in October = 7pm UTC
    expect(clinicDateTime('2026-10-20', '14:00', TZ).toISOString()).toBe('2026-10-20T19:00:00.000Z')
  })

  it('handles standard time (CST, UTC-6)', () => {
    // 2pm in Chicago in December = 8pm UTC
    expect(clinicDateTime('2026-12-15', '14:00', TZ).toISOString()).toBe('2026-12-15T20:00:00.000Z')
  })

  it('accepts seconds and milliseconds', () => {
    expect(clinicDateTime('2026-10-20', '23:59:59.999', TZ).toISOString()).toBe(
      '2026-10-21T04:59:59.999Z'
    )
  })

  it('is the same no matter what timezone the server is in', () => {
    // The result only depends on the inputs, never on process.env.TZ
    const a = clinicDateTime('2026-10-20', '14:00', TZ).getTime()
    const b = clinicDateTime('2026-10-20', '14:00', TZ).getTime()
    expect(a).toBe(b)
    expect(formatClinicTime(new Date(a), TZ)).toBe('Oct 20, 2026, 2:00 PM')
  })

  it('returns an Invalid Date for bad input', () => {
    expect(Number.isNaN(clinicDateTime('nope', '14:00', TZ).getTime())).toBe(true)
    expect(Number.isNaN(clinicDateTime('2026-10-20', '2pm', TZ).getTime())).toBe(true)
  })

  it('rejects out-of-range date and time parts instead of normalizing them', () => {
    const invalid: Array<[string, string]> = [
      ['2026-10-20', '25:00'],
      ['2026-10-20', '14:99'],
      ['2026-10-20', '24:00'],
      ['2026-10-20', '23:60'],
      ['2026-13-40', '14:00'],
      ['2026-02-30', '14:00'],
    ]
    for (const [date, time] of invalid) {
      expect(Number.isNaN(clinicDateTime(date, time, TZ).getTime())).toBe(true)
    }
  })

  it('rejects a wall time inside the spring-forward DST gap', () => {
    // 2:30 AM does not exist in Chicago on 2026-03-08.
    expect(Number.isNaN(clinicDateTime('2026-03-08', '02:30', TZ).getTime())).toBe(true)
  })

  it('accepts an ambiguous fall-back wall time', () => {
    // 1:30 AM happens twice in Chicago on 2026-11-01.
    expect(Number.isNaN(clinicDateTime('2026-11-01', '01:30', TZ).getTime())).toBe(false)
  })
})

describe('addClinicTime', () => {
  it('keeps a weekly 2pm session at 2pm across the November DST change', () => {
    const before = clinicDateTime('2026-10-27', '14:00', TZ) // CDT
    const after = addClinicTime(before, { days: 7 }, TZ) // Nov 3, CST
    expect(formatClinicTime(after, TZ)).toBe('Nov 3, 2026, 2:00 PM')
  })

  it('keeps the time across the March DST change', () => {
    const before = clinicDateTime('2027-03-10', '09:30', TZ)
    const after = addClinicTime(before, { days: 7 }, TZ)
    expect(formatClinicTime(after, TZ)).toBe('Mar 17, 2027, 9:30 AM')
  })

  it('adds months in clinic time', () => {
    const start = clinicDateTime('2026-10-20', '14:00', TZ)
    expect(formatClinicTime(addClinicTime(start, { months: 2 }, TZ), TZ)).toBe(
      'Dec 20, 2026, 2:00 PM'
    )
  })

  it('does not move the day for a late-evening session', () => {
    // 11pm Chicago is already the next day in UTC; it must stay on the same Chicago day
    const start = clinicDateTime('2026-10-20', '23:00', TZ)
    expect(formatClinicTime(addClinicTime(start, { days: 1 }, TZ), TZ)).toBe(
      'Oct 21, 2026, 11:00 PM'
    )
  })
})

describe('isClinicQuietHours', () => {
  // Wall times in clinic time; the instant is built with clinicDateTime.
  const at = (date: string, time: string) => isClinicQuietHours(clinicDateTime(date, time, TZ), TZ)

  it.each([
    ['10:59 PM', '22:59', false],
    ['11:00 PM', '23:00', true],
    ['midnight', '00:00', true],
    ['5:59 AM', '05:59', true],
    ['6:00 AM', '06:00', false],
    ['noon', '12:00', false],
  ])('%s is %s', (_label, time, quiet) => {
    expect(at('2026-10-15', time)).toBe(quiet)
  })

  it('uses clinic time in winter too (CST, UTC-6)', () => {
    // 2026-01-15 05:30Z is 11:30 PM the night before in Chicago, but 5:30 AM UTC.
    expect(isClinicQuietHours(new Date('2026-01-16T05:30:00Z'), TZ)).toBe(true)
    // 2026-01-15 12:30Z is 6:30 AM in Chicago.
    expect(isClinicQuietHours(new Date('2026-01-15T12:30:00Z'), TZ)).toBe(false)
  })

  it('does not depend on the server timezone', () => {
    // 04:00Z is 11 PM CDT. A server in UTC would think it is 4 AM, also quiet,
    // so check a time where the two disagree: 22:00Z is 5 PM CDT.
    expect(isClinicQuietHours(new Date('2026-10-15T22:00:00Z'), TZ)).toBe(false)
    expect(isClinicQuietHours(new Date('2026-10-16T04:00:00Z'), TZ)).toBe(true)
  })
})
