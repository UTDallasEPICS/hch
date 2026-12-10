import { prisma } from './prisma'

export type ClinicianMatch = {
  clinicianUserId: string
  clinicianName: string | null
  /** 0-1. Higher is a better match. 0 means no shared tags, not "excluded". */
  score: number
  matchedTagCount: number
  /** Count of this clinician's currently ACTIVE clients. Informational only --
   * REQ-F-05's "capacity" concept is not yet defined (no threshold exists),
   * so this is surfaced for the admin queue (REQ-F-05c) to eyeball, not used
   * to filter or exclude anyone. See REQ-F-05b follow-up. */
  currentCaseload: number
}

const MIN_WEIGHT = 1
const MAX_WEIGHT = 5

/** Weights are 1-5 by convention but not enforced by the DB; clamp so a bad
 * row can't push a score above 1 or below 0. */
function clampWeight(weight: number): number {
  return Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, weight))
}

/**
 * Ranks every clinician against a client's weighted tags (personality +
 * expertise), for the REQ-F-05 reassignment fail-safe (REQ-F-05c admin queue).
 *
 * Scoring: for each of the client's tags, if a clinician has that same tag,
 * contribute (clientWeight * clinicianWeight) to the clinician's raw score.
 * The raw score is normalized by the client's own total possible weight
 * (each client tag's weight * MAX_WEIGHT), giving a 0-1 "how well does this
 * clinician cover what this client needs" score. A clinician's tags that the
 * client doesn't have contribute nothing -- this intentionally does not
 * penalize a clinician for having a broad skill set unrelated to this client.
 *
 * The client's current clinician is excluded: this is a *re*assignment
 * recommendation, so the person being replaced should never be suggested.
 *
 * Clinicians with zero matching tags are still included, at score 0, so the
 * admin queue can show a complete list rather than an empty one when no
 * clinician happens to share a tag with a given client.
 */
export type ScorableClient = {
  clinicianUserId: string | null
  tags: { tagId: string; weight: number }[]
}

export type ScorableClinician = {
  id: string
  name: string | null
  clinicianTags: { tagId: string; weight: number }[]
  _count: { assignedClients: number }
}

/** Select for the clinicians scoreClinicians needs, so callers can load them once. */
export const scorableClinicianSelect = {
  id: true,
  name: true,
  clinicianTags: { select: { tagId: true, weight: true } },
  _count: { select: { assignedClients: { where: { status: 'ACTIVE' as const } } } },
}

export function loadScorableClinicians(): Promise<ScorableClinician[]> {
  return prisma.user.findMany({ where: { role: 'CLINICIAN' }, select: scorableClinicianSelect })
}

/** Pure scoring step of rankCliniciansForClient, for callers that rank many clients at once. */
export function scoreClinicians(
  client: ScorableClient,
  clinicians: ScorableClinician[]
): ClinicianMatch[] {
  const clientWeightByTagId = new Map<string, number>(
    client.tags.map((t) => [t.tagId, clampWeight(t.weight)])
  )

  const totalPossibleWeight = [...clientWeightByTagId.values()].reduce(
    (sum, w) => sum + w * MAX_WEIGHT,
    0
  )

  const matches: ClinicianMatch[] = clinicians
    .filter((clinician) => clinician.id !== client.clinicianUserId)
    .map((clinician) => {
      let rawScore = 0
      let matchedTagCount = 0
      for (const ct of clinician.clinicianTags) {
        const clientWeight = clientWeightByTagId.get(ct.tagId)
        if (clientWeight !== undefined) {
          rawScore += clientWeight * clampWeight(ct.weight)
          matchedTagCount += 1
        }
      }
      const score = totalPossibleWeight > 0 ? rawScore / totalPossibleWeight : 0
      return {
        clinicianUserId: clinician.id,
        clinicianName: clinician.name,
        score: Math.round(score * 1000) / 1000,
        matchedTagCount,
        currentCaseload: clinician._count.assignedClients,
      }
    })

  matches.sort((a, b) => b.score - a.score || a.currentCaseload - b.currentCaseload)
  return matches
}

export async function rankCliniciansForClient(clientId: string): Promise<ClinicianMatch[]> {
  const client = await prisma.client.findUnique({
    where: { id: clientId },
    include: { tags: true },
  })
  if (!client) {
    throw new Error(`Client not found: ${clientId}`)
  }

  const clinicians = await prisma.user.findMany({
    where: {
      role: 'CLINICIAN',
      ...(client.clinicianUserId ? { id: { not: client.clinicianUserId } } : {}),
    },
    select: scorableClinicianSelect,
  })

  return scoreClinicians(client, clinicians)
}
