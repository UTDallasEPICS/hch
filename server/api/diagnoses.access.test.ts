/**
 * #205 access tests, same style as rbac.access.test.ts: diagnoses are PHI and
 * follow the client chart rule (admins any client, clinicians only assigned
 * clients, clients never).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { H3Event } from 'h3'

const state = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  body: {} as Record<string, unknown>,
  assignedClinician: 'doc-assigned' as string | null,
}))

vi.mock('h3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('h3')>()
  return {
    ...actual,
    getRouterParam: vi.fn((_event: unknown, name: string) => state.params[name]),
    readBody: vi.fn(async () => state.body),
  }
})
vi.mock('../utils/prisma', () => ({
  prisma: {
    client: {
      findUnique: vi.fn(async () => ({ clinicianUserId: state.assignedClinician })),
    },
  },
}))
vi.mock('../utils/client-diagnoses', () => ({
  listClientDiagnoses: vi.fn(async () => ({ active: [], removed: [] })),
  addClientDiagnosis: vi.fn(async () => ({})),
  removeClientDiagnosis: vi.fn(async () => ({})),
  setPrimaryClientDiagnosis: vi.fn(async () => ({})),
}))

import {
  addClientDiagnosis,
  listClientDiagnoses,
  removeClientDiagnosis,
  setPrimaryClientDiagnosis,
} from '../utils/client-diagnoses'
import listGet from './clients/[id]/diagnoses/index.get'
import addPost from './clients/[id]/diagnoses/index.post'
import removeDelete from './clients/[id]/diagnoses/[diagnosisId].delete'
import primaryPatch from './clients/[id]/diagnoses/[diagnosisId].patch'

function eventAs(id: string, role: 'ADMIN' | 'CLINICIAN' | 'CLIENT'): H3Event {
  return {
    context: {
      user: { id, role },
      isAdmin: role === 'ADMIN',
      isClinician: role === 'CLINICIAN',
      isStaff: role !== 'CLIENT',
    },
  } as unknown as H3Event
}

const routes = [
  ['GET list', listGet, listClientDiagnoses],
  ['POST add', addPost, addClientDiagnosis],
  ['DELETE remove', removeDelete, removeClientDiagnosis],
  ['PATCH primary', primaryPatch, setPrimaryClientDiagnosis],
] as const

beforeEach(() => {
  vi.clearAllMocks()
  state.params = { id: 'client-user', diagnosisId: 'dx-1' }
  state.body = { code: 'F41.1', isPrimary: true }
  state.assignedClinician = 'doc-assigned'
})

describe.each(routes)('%s', (_name, handler, impl) => {
  it('allows an admin for any client', async () => {
    state.assignedClinician = null
    await handler(eventAs('admin', 'ADMIN'))
    expect(impl).toHaveBeenCalled()
  })

  it('allows the assigned clinician', async () => {
    await handler(eventAs('doc-assigned', 'CLINICIAN'))
    expect(impl).toHaveBeenCalled()
  })

  it('rejects a clinician who is not assigned with 403', async () => {
    await expect(handler(eventAs('doc-other', 'CLINICIAN'))).rejects.toMatchObject({
      statusCode: 403,
    })
    expect(impl).not.toHaveBeenCalled()
  })

  it('rejects the client themselves with 403 (staff-only in v1)', async () => {
    await expect(handler(eventAs('client-user', 'CLIENT'))).rejects.toMatchObject({
      statusCode: 403,
    })
    expect(impl).not.toHaveBeenCalled()
  })

  it('rejects the previous clinician right after reassignment', async () => {
    state.assignedClinician = 'doc-new'
    await expect(handler(eventAs('doc-assigned', 'CLINICIAN'))).rejects.toMatchObject({
      statusCode: 403,
    })
  })
})

describe('input validation', () => {
  it('POST passes the acting user and code through', async () => {
    await addPost(eventAs('doc-assigned', 'CLINICIAN'))
    expect(addClientDiagnosis).toHaveBeenCalledWith('client-user', 'doc-assigned', {
      code: 'F41.1',
      isPrimary: true,
    })
  })

  it.each([
    [{}],
    [{ code: '' }],
    [{ code: 'x'.repeat(11) }],
    [{ code: 'F41.1', isPrimary: 'yes' }],
  ])('POST rejects %o with 400', async (body) => {
    state.body = body
    await expect(addPost(eventAs('admin', 'ADMIN'))).rejects.toMatchObject({ statusCode: 400 })
  })

  it('PATCH only accepts { isPrimary: true }', async () => {
    state.body = { isPrimary: false }
    await expect(primaryPatch(eventAs('admin', 'ADMIN'))).rejects.toMatchObject({
      statusCode: 400,
    })
  })
})
