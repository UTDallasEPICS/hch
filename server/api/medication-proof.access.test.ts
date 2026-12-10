import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { H3Event } from 'h3'

// Access rules and validation for medication proof files (#225).

const state = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  parts: undefined as { name?: string; filename?: string; data: Buffer }[] | undefined,
  headers: {} as Record<string, unknown>,
}))

vi.mock('h3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('h3')>()
  return {
    ...actual,
    getRouterParam: vi.fn((_event: unknown, name: string) => state.params[name]),
    readMultipartFormData: vi.fn(async () => state.parts),
    setHeader: vi.fn((_event: unknown, name: string, value: unknown) => {
      state.headers[name] = value
    }),
  }
})

const fsMock = vi.hoisted(() => ({
  mkdir: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
  readFile: vi.fn(),
  unlink: vi.fn(async (_path: string) => undefined),
}))
vi.mock('node:fs/promises', () => ({ ...fsMock, default: fsMock }))

vi.mock('../utils/prisma', () => ({
  prisma: {
    client: { findUnique: vi.fn() },
    medicationHistory: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}))

import { prisma } from '../utils/prisma'
import uploadProof from './client/medication-history/[id]/proof.post'
import removeProof from './client/medication-history/[id]/proof.delete'
import downloadProof from './medication-history/[id]/proof.get'
import deleteMedication from './client/medication-history/[id].delete'
import { MAX_PROOF_SIZE_BYTES } from '../utils/medication-proof'

type Mock = ReturnType<typeof vi.fn>
const clientFindUnique = prisma.client.findUnique as unknown as Mock
const med = prisma.medicationHistory as unknown as Record<
  'findUnique' | 'findFirst' | 'update' | 'deleteMany',
  Mock
>

function makeEvent(userId: string, role: 'ADMIN' | 'CLINICIAN' | 'CLIENT'): H3Event {
  return {
    context: {
      user: { id: userId, role },
      isAdmin: role === 'ADMIN',
      isClinician: role === 'CLINICIAN',
      isStaff: role === 'ADMIN' || role === 'CLINICIAN',
    },
  } as unknown as H3Event
}

const clientA = () => makeEvent('user-A', 'CLIENT')
const OLD_FILE = '11111111-1111-1111-1111-111111111111.pdf'
const NEW_FILE = /^[0-9a-f-]{36}\.(pdf|png|jpg)$/

const pdf = Buffer.from('%PDF-1.7 rest of file')
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])
const filePart = (data: Buffer, filename = 'label.pdf') => [{ name: 'file', filename, data }]

beforeEach(() => {
  state.params = { id: 'rec-1' }
  state.parts = undefined
  state.headers = {}
  clientFindUnique.mockReset()
  for (const fn of [...Object.values(med), ...Object.values(fsMock)]) fn.mockReset()
  fsMock.mkdir.mockResolvedValue(undefined)
  fsMock.writeFile.mockResolvedValue(undefined)
  fsMock.unlink.mockResolvedValue(undefined)
})

describe('upload / replace', () => {
  beforeEach(() => {
    clientFindUnique.mockResolvedValue({ id: 'client-A' })
    med.findFirst.mockResolvedValue({ id: 'rec-1', proofPath: null })
    med.update.mockResolvedValue({ id: 'rec-1', proofName: 'label.pdf' })
  })

  it.each([
    ['PDF', pdf, '.pdf'],
    ['PNG', png, '.png'],
    ['JPEG', jpg, '.jpg'],
  ])('accepts a %s and stores it under a random name', async (_label, data, ext) => {
    state.parts = filePart(data, `scan${ext}`)
    await uploadProof(clientA())
    expect(med.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'rec-1', clientId: 'client-A' } })
    )
    const { data: saved } = med.update.mock.calls[0]![0]
    expect(saved.proofPath).toMatch(NEW_FILE)
    expect(saved.proofPath.endsWith(ext)).toBe(true)
    expect(saved.proofName).toBe(`scan${ext}`)
    expect(fsMock.writeFile).toHaveBeenCalledTimes(1)
  })

  it('never returns the stored path', async () => {
    state.parts = filePart(pdf)
    await uploadProof(clientA())
    expect(med.update.mock.calls[0]![0].select).not.toHaveProperty('proofPath')
  })

  it('removes the old file only after the row points at the new one', async () => {
    med.findFirst.mockResolvedValue({ id: 'rec-1', proofPath: OLD_FILE })
    state.parts = filePart(pdf)
    await uploadProof(clientA())
    expect(fsMock.unlink).toHaveBeenCalledTimes(1)
    expect(String(fsMock.unlink.mock.calls[0]![0])).toContain(OLD_FILE)
    expect(med.update.mock.invocationCallOrder[0]!).toBeLessThan(
      fsMock.unlink.mock.invocationCallOrder[0]!
    )
  })

  it('removes the new file if the database update fails', async () => {
    med.findFirst.mockResolvedValue({ id: 'rec-1', proofPath: OLD_FILE })
    med.update.mockRejectedValue(new Error('db down'))
    state.parts = filePart(pdf)
    await expect(uploadProof(clientA())).rejects.toThrow('db down')
    expect(fsMock.unlink).toHaveBeenCalledTimes(1)
    expect(String(fsMock.unlink.mock.calls[0]![0])).not.toContain(OLD_FILE)
  })

  it('strips path parts from the original name', async () => {
    state.parts = filePart(pdf, '..\\..\\C:\\secret\\"label".pdf')
    await uploadProof(clientA())
    expect(med.update.mock.calls[0]![0].data.proofName).toBe('label.pdf')
  })

  it.each([
    ['no file', undefined, 'No file uploaded'],
    ['an empty file', filePart(Buffer.alloc(0)), 'No file uploaded'],
    [
      'a text file named .pdf',
      filePart(Buffer.from('hello'), 'fake.pdf'),
      'Only PDF, JPEG, or PNG',
    ],
    [
      'a file over 10 MB',
      filePart(Buffer.concat([pdf, Buffer.alloc(MAX_PROOF_SIZE_BYTES)])),
      '10 MB or smaller',
    ],
  ])('rejects %s with 400', async (_label, parts, message) => {
    state.parts = parts
    await expect(uploadProof(clientA())).rejects.toMatchObject({
      statusCode: 400,
      statusMessage: expect.stringContaining(message),
    })
    expect(fsMock.writeFile).not.toHaveBeenCalled()
    expect(med.update).not.toHaveBeenCalled()
  })

  it("returns 404 for another client's record without reading the upload", async () => {
    med.findFirst.mockResolvedValue(null)
    state.parts = filePart(pdf)
    await expect(uploadProof(clientA())).rejects.toMatchObject({ statusCode: 404 })
    expect(fsMock.writeFile).not.toHaveBeenCalled()
  })

  it('returns 404 when the client has no Client row', async () => {
    clientFindUnique.mockResolvedValue(null)
    state.parts = filePart(pdf)
    await expect(uploadProof(clientA())).rejects.toMatchObject({ statusCode: 404 })
  })

  it.each(['ADMIN', 'CLINICIAN'] as const)('blocks %s from uploading or removing', async (role) => {
    state.parts = filePart(pdf)
    await expect(uploadProof(makeEvent('staff-1', role))).rejects.toMatchObject({
      statusCode: 403,
    })
    await expect(removeProof(makeEvent('staff-1', role))).rejects.toMatchObject({
      statusCode: 403,
    })
    expect(med.update).not.toHaveBeenCalled()
  })
})

describe('remove', () => {
  beforeEach(() => {
    clientFindUnique.mockResolvedValue({ id: 'client-A' })
  })

  it('clears the fields and deletes the file', async () => {
    med.findFirst.mockResolvedValue({ id: 'rec-1', proofPath: OLD_FILE })
    med.update.mockResolvedValue({ id: 'rec-1', proofName: null })
    await removeProof(clientA())
    expect(med.update.mock.calls[0]![0].data).toEqual({ proofPath: null, proofName: null })
    expect(String(fsMock.unlink.mock.calls[0]![0])).toContain(OLD_FILE)
  })

  it('returns 404 when there is no file', async () => {
    med.findFirst.mockResolvedValue({ id: 'rec-1', proofPath: null })
    await expect(removeProof(clientA())).rejects.toMatchObject({ statusCode: 404 })
    expect(med.update).not.toHaveBeenCalled()
  })

  it("returns 404 for another client's record", async () => {
    med.findFirst.mockResolvedValue(null)
    await expect(removeProof(clientA())).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('deleting the medication entry', () => {
  it('also deletes its proof file', async () => {
    clientFindUnique.mockResolvedValue({ id: 'client-A' })
    med.findFirst.mockResolvedValue({ proofPath: OLD_FILE })
    med.deleteMany.mockResolvedValue({ count: 1 })
    await deleteMedication(clientA())
    expect(String(fsMock.unlink.mock.calls[0]![0])).toContain(OLD_FILE)
  })
})

describe('download', () => {
  beforeEach(() => {
    med.findUnique.mockResolvedValue({
      proofPath: OLD_FILE,
      proofName: 'label.pdf',
      client: { userId: 'user-A' },
    })
    // Used by the access check to find the assigned clinician.
    clientFindUnique.mockResolvedValue({ clinicianUserId: 'clinician-A' })
    fsMock.readFile.mockResolvedValue(pdf)
  })

  it.each([
    ['the owning client', clientA],
    ['the assigned clinician', () => makeEvent('clinician-A', 'CLINICIAN')],
    ['an admin', () => makeEvent('admin-1', 'ADMIN')],
  ])('lets %s download', async (_label, event) => {
    await expect(downloadProof(event())).resolves.toEqual(pdf)
    expect(state.headers['Content-Type']).toBe('application/pdf')
    expect(state.headers['Content-Disposition']).toContain('attachment;')
    expect(state.headers['Cache-Control']).toBe('no-store')
  })

  it.each([
    ['another client', () => makeEvent('user-B', 'CLIENT')],
    ['an unassigned clinician', () => makeEvent('clinician-B', 'CLINICIAN')],
  ])('blocks %s with 403 and never reads the file', async (_label, event) => {
    await expect(downloadProof(event())).rejects.toMatchObject({ statusCode: 403 })
    expect(fsMock.readFile).not.toHaveBeenCalled()
  })

  it('blocks anyone not logged in with 401', async () => {
    const event = { context: {} } as unknown as H3Event
    await expect(downloadProof(event)).rejects.toMatchObject({ statusCode: 401 })
  })

  it('returns 404 when the record has no file', async () => {
    med.findUnique.mockResolvedValue({
      proofPath: null,
      proofName: null,
      client: { userId: 'user-A' },
    })
    await expect(downloadProof(clientA())).rejects.toMatchObject({ statusCode: 404 })
  })

  it('returns 404 when the record does not exist', async () => {
    med.findUnique.mockResolvedValue(null)
    await expect(downloadProof(clientA())).rejects.toMatchObject({ statusCode: 404 })
  })

  it('returns 404 when the file is missing on disk', async () => {
    fsMock.readFile.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }))
    await expect(downloadProof(clientA())).rejects.toMatchObject({ statusCode: 404 })
  })

  it('refuses a stored name that is not a generated one', async () => {
    med.findUnique.mockResolvedValue({
      proofPath: '../../.env',
      proofName: 'x',
      client: { userId: 'user-A' },
    })
    await expect(downloadProof(clientA())).rejects.toMatchObject({ statusCode: 500 })
    expect(fsMock.readFile).not.toHaveBeenCalled()
  })

  it('encodes non-ASCII and quote characters in the download name', async () => {
    med.findUnique.mockResolvedValue({
      proofPath: OLD_FILE,
      proofName: 'récépissé "1".pdf',
      client: { userId: 'user-A' },
    })
    await downloadProof(clientA())
    const header = String(state.headers['Content-Disposition'])
    expect(header).toContain('filename="r_c_piss_ _1_.pdf"')
    expect(header).toContain("filename*=UTF-8''r%C3%A9c%C3%A9piss%C3%A9%20%221%22.pdf")
  })
})
