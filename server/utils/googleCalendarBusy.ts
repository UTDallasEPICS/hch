import { createError } from 'h3'
import { getActiveCalendarAuth } from './googleCalendarSync'
import { getAssignedClinicianUserId } from './clinician-access'
import { clinicDateTime } from './clinic-time'

export interface BusyInterval {
  start: Date
  end: Date
}

export interface GetBusyIntervalsOptions {
  skipCache?: boolean
}

export interface BusyIntervalsResult {
  intervals: BusyInterval[]
  degraded: boolean
}

const APP_SOURCE = 'hope-cope-heal'
const GOOGLE_CALENDAR_API = 'https://www.googleapis.com/calendar/v3'
const CACHE_TTL_MS = 5 * 60 * 1000
const MAX_CACHE_ENTRIES = 500
const GOOGLE_FETCH_TIMEOUT_MS = 8000
// ponytail: page cap bounds one lookup to 2500 events; raise it if wide ranges come back truncated.
const MAX_PAGES = 10

interface CacheEntry {
  expiresAt: number
  intervals: BusyInterval[]
}

const busyCache = new Map<string, CacheEntry>()

function pruneExpiredCache(now: number): void {
  for (const [key, entry] of busyCache.entries()) {
    if (entry.expiresAt <= now) {
      busyCache.delete(key)
    }
  }
  while (busyCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = busyCache.keys().next().value
    if (!oldestKey) break
    busyCache.delete(oldestKey)
  }
}

function parseBoundaryDate(boundary?: { dateTime?: string; date?: string }): Date | null {
  if (!boundary) return null
  // All-day events only have a date: that day starts at midnight clinic time, not UTC.
  const parsed = boundary.dateTime
    ? new Date(boundary.dateTime)
    : boundary.date
      ? clinicDateTime(boundary.date, '00:00')
      : null
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null
}

function isAppCreatedEvent(event: Record<string, any>): boolean {
  const priv = event?.extendedProperties?.private
  if (!priv || typeof priv !== 'object') return false
  return priv.appSource === APP_SOURCE || Boolean(priv.appointmentId)
}

export async function getGoogleCalendarBusyIntervals(
  clinicianUserId: string,
  rangeStart: Date,
  rangeEnd: Date,
  options: GetBusyIntervalsOptions = {}
): Promise<BusyIntervalsResult> {
  if (!clinicianUserId || rangeEnd <= rangeStart) {
    return { intervals: [], degraded: false }
  }

  const startIso = rangeStart.toISOString()
  const endIso = rangeEnd.toISOString()
  const cacheKey = `${clinicianUserId}:${startIso}:${endIso}`
  const now = Date.now()

  if (!options.skipCache) {
    const cached = busyCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      return { intervals: cached.intervals, degraded: false }
    }
  }

  try {
    const auth = await getActiveCalendarAuth(clinicianUserId)
    if (!auth) {
      return { intervals: [], degraded: false }
    }

    const calendarId = encodeURIComponent(auth.calendarId || 'primary')
    const items: Array<Record<string, any>> = []
    let pageToken: string | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({
        singleEvents: 'true',
        timeMin: startIso,
        timeMax: endIso,
        orderBy: 'startTime',
        maxResults: '250',
        ...(pageToken && { pageToken }),
      })

      const res = await fetch(
        `${GOOGLE_CALENDAR_API}/calendars/${calendarId}/events?${params.toString()}`,
        {
          headers: {
            Authorization: `Bearer ${auth.accessToken}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS),
        }
      )

      if (!res.ok) {
        console.warn('[googleCalendarBusy] Google Calendar API error', {
          clinicianUserId,
          status: res.status,
        })
        return { intervals: [], degraded: true }
      }

      const data = await res.json()
      if (Array.isArray(data?.items)) items.push(...data.items)
      pageToken = typeof data?.nextPageToken === 'string' ? data.nextPageToken : undefined
      if (!pageToken) break
    }

    const intervals: BusyInterval[] = []
    for (const item of items) {
      if (item.status === 'cancelled') continue
      if (item.transparency === 'transparent') continue
      if (isAppCreatedEvent(item)) continue

      const start = parseBoundaryDate(item.start)
      const end = parseBoundaryDate(item.end)
      if (!start || !end || end <= start) continue

      intervals.push({ start, end })
    }

    pruneExpiredCache(now)
    busyCache.set(cacheKey, {
      expiresAt: now + CACHE_TTL_MS,
      intervals,
    })

    return { intervals, degraded: false }
  } catch (err) {
    console.warn('[googleCalendarBusy] Failed to fetch busy intervals', {
      clinicianUserId,
      error: err instanceof Error ? err.message : 'unknown_error',
    })
    return { intervals: [], degraded: true }
  }
}

export function intervalsOverlap(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
  return aStart < bEnd && aEnd > bStart
}
/**
 * Throws 409 when the client's assigned clinician has a Google Calendar event that
 * overlaps [start, end). Calls Google, so run it BEFORE any DB transaction.
 * No assigned clinician, no connected calendar, or a failed Google call: allowed.
 */
export async function assertNoGoogleCalendarConflict(
  clientUserId: string,
  start: Date,
  end: Date
): Promise<void> {
  const clinicianUserId = await getAssignedClinicianUserId(clientUserId)
  if (!clinicianUserId) return
  const busy = await getGoogleCalendarBusyIntervals(clinicianUserId, start, end, {
    skipCache: true,
  })
  if (busy.degraded) {
    console.warn('[googleCalendarBusy] conflict check degraded; allowing booking', {
      clinicianUserId,
    })
    return
  }
  if (busy.intervals.some((b) => intervalsOverlap(start, end, b.start, b.end))) {
    throw createError({
      statusCode: 409,
      statusMessage: "That time conflicts with the clinician's Google Calendar",
    })
  }
}
