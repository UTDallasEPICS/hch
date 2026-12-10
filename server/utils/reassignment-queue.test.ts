import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('./prisma', () => ({
  prisma: { client: { findMany: vi.fn() } },
}))
vi.mock('./clinician-match', () => ({
  loadScorableClinicians: vi.fn(async () => []),
  scoreClinicians: vi.fn(),
}))

import { prisma } from './prisma'
import { loadScorableClinicians, scoreClinicians } from './clinician-match'
import { listClientsNeedingReassignment } from './reassignment-queue'

const findMany = prisma.client.findMany as unknown as ReturnType<typeof vi.fn>
const rank = scoreClinicians as unknown as ReturnType<typeof vi.fn>
const loadClinicians = loadScorableClinicians as unknown as ReturnType<typeof vi.fn>

const match = (id: string, score: number) => ({
  clinicianUserId: id,
  clinicianName: id,
  score,
  matchedTagCount: 1,
  currentCaseload: 0,
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('listClientsNeedingReassignment', () => {
  it('queries non-archived clients with no clinician or a non-clinician', async () => {
    findMany.mockResolvedValue([])
    await listClientsNeedingReassignment()
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: { not: 'ARCHIVED' },
          OR: [
            { clinicianUserId: null },
            { clinician: { role: { not: 'CLINICIAN' } } },
            { reassignmentRequestedAt: { not: null } },
          ],
        },
      })
    )
  })

  it('labels the reason and keeps the top 3 recommendations', async () => {
    findMany.mockResolvedValue([
      {
        id: 'c1',
        userId: 'u1',
        status: 'ACTIVE',
        clinicianUserId: 'former-clinician',
        user: { name: 'Alex', email: 'alex@x.test' },
        reassignmentRequestedAt: null,
        reassignmentRequestReason: null,
        clinician: { name: 'Dr. Gone', role: 'CLIENT' },
      },
      {
        id: 'c2',
        userId: 'u2',
        status: 'ACTIVE',
        clinicianUserId: null,
        user: { name: 'Blair', email: 'blair@x.test' },
        clinician: null,
      },
    ])
    rank.mockReturnValue([match('a', 0.9), match('b', 0.5), match('c', 0.2), match('d', 0)])

    const result = await listClientsNeedingReassignment()

    // Clinicians load once for the whole queue, then each client is scored in memory.
    expect(loadClinicians).toHaveBeenCalledTimes(1)
    expect(rank).toHaveBeenCalledTimes(2)
    expect(rank).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }), [])
    expect(result[0]).toMatchObject({
      clientUserId: 'u1',
      reason: 'CLINICIAN_LEFT',
      previousClinicianName: 'Dr. Gone',
    })
    expect(result[1]).toMatchObject({
      clientUserId: 'u2',
      reason: 'UNASSIGNED',
      previousClinicianName: null,
    })
    expect(result[0]?.recommendations.map((r) => r.clinicianUserId)).toEqual(['a', 'b', 'c'])
  })

  it('lists ACTIVE clients before waitlisted/incomplete ones', async () => {
    const row = (id: string, status: string) => ({
      id,
      userId: id,
      status,
      clinicianUserId: null,
      user: { name: id, email: `${id}@x.test` },
      clinician: null,
    })
    findMany.mockResolvedValue([row('w', 'WAITLIST'), row('a', 'ACTIVE'), row('i', 'INCOMPLETE')])
    rank.mockReturnValue([])

    const result = await listClientsNeedingReassignment()
    expect(result.map((r) => r.clientUserId)).toEqual(['a', 'w', 'i'])
  })

  it('labels a client-requested change and carries the request details', async () => {
    const requestedAt = new Date('2026-11-01T00:00:00Z')
    findMany.mockResolvedValue([
      {
        id: 'c1',
        userId: 'u1',
        status: 'ACTIVE',
        clinicianUserId: 'doc',
        reassignmentRequestedAt: requestedAt,
        reassignmentRequestReason: 'Looking for someone with grief experience',
        user: { name: 'Alex', email: 'alex@x.test' },
        clinician: { name: 'Dr. Current', role: 'CLINICIAN' },
      },
    ])
    rank.mockReturnValue([])

    const [item] = await listClientsNeedingReassignment()
    expect(item).toMatchObject({
      reason: 'CLIENT_REQUESTED',
      previousClinicianName: 'Dr. Current',
      requestedAt,
      requestReason: 'Looking for someone with grief experience',
    })
  })
})
