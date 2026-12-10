import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { H3Event } from 'h3'

const state = vi.hoisted(() => ({ query: {} as Record<string, string> }))

vi.mock('h3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('h3')>()
  return { ...actual, getQuery: vi.fn(() => state.query) }
})
vi.mock('../../utils/prisma', () => ({ prisma: {} }))
vi.mock('../../utils/icd10-search', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/icd10-search')>()),
  searchIcd10Codes: vi.fn(async () => ({ items: [], page: 1, pageSize: 25, hasMore: false })),
}))

import { searchIcd10Codes } from '../../utils/icd10-search'
import handler from './search.get'

const search = searchIcd10Codes as unknown as ReturnType<typeof vi.fn>

function makeEvent(role: 'ADMIN' | 'CLINICIAN' | 'CLIENT' | null): H3Event {
  return {
    context: role
      ? {
          user: { id: 'u', role },
          isAdmin: role === 'ADMIN',
          isClinician: role === 'CLINICIAN',
          isStaff: role !== 'CLIENT',
        }
      : {},
  } as unknown as H3Event
}

beforeEach(() => {
  vi.clearAllMocks()
  state.query = {}
})

describe('GET /api/icd10/search', () => {
  it('rejects signed-out users with 401', async () => {
    await expect(handler(makeEvent(null))).rejects.toMatchObject({ statusCode: 401 })
  })

  it('rejects clients with 403', async () => {
    await expect(handler(makeEvent('CLIENT'))).rejects.toMatchObject({ statusCode: 403 })
    expect(search).not.toHaveBeenCalled()
  })

  it.each(['ADMIN', 'CLINICIAN'] as const)('allows %s, with defaults', async (role) => {
    await handler(makeEvent(role))
    expect(search).toHaveBeenCalledWith(expect.anything(), { q: '', page: 1, pageSize: 25 })
  })

  it('parses page and pageSize from the query string', async () => {
    state.query = { q: 'anxiety', page: '3', pageSize: '10' }
    await handler(makeEvent('CLINICIAN'))
    expect(search).toHaveBeenCalledWith(expect.anything(), { q: 'anxiety', page: 3, pageSize: 10 })
  })

  it.each([
    [{ pageSize: '51' }],
    [{ pageSize: '0' }],
    [{ page: '0' }],
    [{ page: 'abc' }],
    [{ q: 'x'.repeat(101) }],
  ])('rejects invalid query %o with 400', async (query) => {
    state.query = query as Record<string, string>
    await expect(handler(makeEvent('ADMIN'))).rejects.toMatchObject({ statusCode: 400 })
    expect(search).not.toHaveBeenCalled()
  })
})
