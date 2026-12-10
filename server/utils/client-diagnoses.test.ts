/**
 * Runs the diagnosis rules against a real throwaway SQLite database built
 * from every migration, so transactions and constraints are exercised for
 * real. Route-level access checks are in server/api/diagnoses.access.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const env = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'client-diagnoses-'))
  process.env.DATABASE_URL = `file:${join(dir, 't.db')}`
  return { dir, file: join(dir, 't.db') }
})

import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { prisma } from './prisma'
import {
  addClientDiagnosis,
  listClientDiagnoses,
  removeClientDiagnosis,
  setPrimaryClientDiagnosis,
} from './client-diagnoses'

const CLIENT = 'client-user'
const STAFF = 'staff-user'

beforeAll(async () => {
  const migrationsDir = fileURLToPath(new URL('../../prisma/migrations', import.meta.url))
  const raw = new Database(env.file)
  for (const dir of readdirSync(migrationsDir)
    .filter((d) => /^\d+_/.test(d))
    .sort()) {
    raw.exec(readFileSync(join(migrationsDir, dir, 'migration.sql'), 'utf8'))
  }
  raw.close()

  await prisma.user.createMany({
    data: [
      { id: CLIENT, name: 'Alex Client', email: 'alex@x.test', role: 'CLIENT' },
      { id: STAFF, name: 'Dr. Staff', email: 'staff@x.test', role: 'CLINICIAN' },
    ],
  })
  await prisma.client.create({ data: { userId: CLIENT } })
  await prisma.icdCode.createMany({
    data: [
      ['F41.1', 'Generalized anxiety disorder', true],
      ['F43.22', 'Adjustment disorder with anxiety', true],
      ['F43.81', 'Prolonged grief disorder', true],
      ['D69.1', 'Qualitative platelet defects', false],
    ].map(([code, description, active]) => ({
      code: code as string,
      searchCode: (code as string).replace('.', ''),
      description: description as string,
      category: (code as string).slice(0, 3),
      active: active as boolean,
      version: 'FY2027',
    })),
  })
})

beforeEach(async () => {
  await prisma.clientDiagnosis.deleteMany()
  await prisma.changeAudit.deleteMany()
})

afterAll(async () => {
  await prisma.$disconnect()
  rmSync(env.dir, { recursive: true, force: true })
})

const add = (code: string, isPrimary?: boolean) =>
  addClientDiagnosis(CLIENT, STAFF, { code, isPrimary })

const primaries = async () =>
  (await listClientDiagnoses(CLIENT)).active.filter((d) => d.isPrimary).map((d) => d.code)

describe('client diagnoses', () => {
  it('makes the first diagnosis primary and later ones secondary', async () => {
    const first = await add('F41.1')
    const second = await add('F43.22')
    expect(first.isPrimary).toBe(true)
    expect(second.isPrimary).toBe(false)
    expect(first).toMatchObject({
      description: 'Generalized anxiety disorder',
      addedByName: 'Dr. Staff',
    })
  })

  it('accepts codes without the dot or in lowercase', async () => {
    expect((await add('f4322')).code).toBe('F43.22')
  })

  it('adding with isPrimary moves primary; there is only ever one', async () => {
    await add('F41.1')
    await add('F43.22', true)
    expect(await primaries()).toEqual(['F43.22'])
  })

  it('setPrimary moves primary to another active diagnosis', async () => {
    await add('F41.1')
    const grief = await add('F43.81')
    await setPrimaryClientDiagnosis(CLIENT, STAFF, grief.id)
    expect(await primaries()).toEqual(['F43.81'])
  })

  it('rejects unknown, retired and duplicate active codes', async () => {
    await expect(add('Z99.99')).rejects.toMatchObject({ statusCode: 400 })
    await expect(add('D69.1')).rejects.toMatchObject({ statusCode: 400 })
    await add('F41.1')
    await expect(add('F41.1')).rejects.toMatchObject({ statusCode: 409 })
  })

  it('removal is a soft delete kept in history, and the code can be re-added', async () => {
    const gad = await add('F41.1')
    await removeClientDiagnosis(CLIENT, STAFF, gad.id)

    const list = await listClientDiagnoses(CLIENT)
    expect(list.active).toEqual([])
    expect(list.removed).toEqual([
      expect.objectContaining({ code: 'F41.1', removedByName: 'Dr. Staff' }),
    ])
    expect(await prisma.clientDiagnosis.count()).toBe(1)

    // Re-adding works, and becomes primary since there's no active primary now.
    expect((await add('F41.1')).isPrimary).toBe(true)
  })

  it('removing the primary does not auto-promote another diagnosis', async () => {
    const gad = await add('F41.1')
    await add('F43.22')
    await removeClientDiagnosis(CLIENT, STAFF, gad.id)
    expect(await primaries()).toEqual([])

    // A later add stays secondary while another diagnosis is still active.
    expect((await add('F43.81')).isPrimary).toBe(false)
    expect(await primaries()).toEqual([])
  })

  it('404s for a diagnosis that is already removed or belongs to another client', async () => {
    const gad = await add('F41.1')
    await removeClientDiagnosis(CLIENT, STAFF, gad.id)
    await expect(removeClientDiagnosis(CLIENT, STAFF, gad.id)).rejects.toMatchObject({
      statusCode: 404,
    })
    await expect(setPrimaryClientDiagnosis(CLIENT, STAFF, 'nope')).rejects.toMatchObject({
      statusCode: 404,
    })
  })

  it('404s for an unknown client', async () => {
    await expect(listClientDiagnoses('nobody')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('writes a DIAGNOSIS ChangeAudit row for add, primary change and remove', async () => {
    await add('F41.1')
    const grief = await add('F43.81')
    await setPrimaryClientDiagnosis(CLIENT, STAFF, grief.id)
    await removeClientDiagnosis(CLIENT, STAFF, grief.id)

    const audits = await prisma.changeAudit.findMany({ orderBy: { signedAt: 'asc' } })
    expect(audits.map((a) => [a.entityType, a.entityId, a.signedById])).toEqual(
      Array(4).fill(['DIAGNOSIS', CLIENT, STAFF])
    )
    expect(audits.map((a) => JSON.parse(a.newValue!).action)).toEqual([
      'ADDED',
      'ADDED',
      'PRIMARY_CHANGED',
      'REMOVED',
    ])
  })

  it('a failed add leaves no partial changes', async () => {
    await add('F41.1')
    await expect(add('F41.1', true)).rejects.toMatchObject({ statusCode: 409 })
    expect(await primaries()).toEqual(['F41.1'])
    expect(await prisma.changeAudit.count()).toBe(1)
  })
})
