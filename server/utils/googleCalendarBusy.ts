import { getActiveCalendarAuth } from './googleCalendarSync'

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
  const raw = boundary.dateTime ?? boundary.date
  if (!raw) return null
  const parsed = new Date(raw)
  return Number.isNaN(parsed.getTime()) ? null : parsed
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
    const params = new URLSearchParams({
      singleEvents: 'true',
      timeMin: startIso,
      timeMax: endIso,
      orderBy: 'startTime',
      maxResults: '250',
    })

    const res = await fetch(`${GOOGLE_CALENDAR_API}/calendars/${calendarId}/events?${params.toString()}`, {
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        Accept: 'application/json',
      },
    })

    if (!res.ok) {
      console.warn('[googleCalendarBusy] Google Calendar API error', {
        clinicianUserId,
        status: res.status,
      })
      return { intervals: [], degraded: true }
    }

    const data = await res.json()
    const items: Array<Record<string, any>> = Array.isArray(data?.items) ? data.items : []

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

export function intervalsOverlap(
  aStart: Date,
  aEnd: Date,
  bStart: Date,
  bEnd: Date
): boolean {
  return aStart < bEnd && aEnd > bStart
}