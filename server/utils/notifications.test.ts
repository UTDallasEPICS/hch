import { describe, it, expect, vi, beforeEach } from 'vitest'

// emailUsers (#187): one rejected address must not stop the other emails.
vi.mock('./prisma', () => ({
  prisma: { user: { findMany: vi.fn() } },
}))
vi.mock('./clinician-access', () => ({ getAssignedClinicianUserId: vi.fn() }))
vi.mock('./email-template', () => ({ sendNotificationEmail: vi.fn() }))

import { prisma } from './prisma'
import { sendNotificationEmail } from './email-template'
import { emailUsers } from './notifications'

type Mock = ReturnType<typeof vi.fn>
const findMany = prisma.user.findMany as unknown as Mock
const send = sendNotificationEmail as unknown as Mock

const content = { subject: 'Session reminder', intro: 'Reminder.' }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  findMany.mockResolvedValue([
    { id: 'u1', email: 'one@example.test' },
    { id: 'u2', email: 'bad@example.test' },
    { id: 'u3', email: 'three@example.test' },
  ])
})

describe('emailUsers', () => {
  it('emails each user separately', async () => {
    await emailUsers(['u1', 'u2', 'u3'], content)
    expect(send.mock.calls.map((c) => c[0].to)).toEqual([
      'one@example.test',
      'bad@example.test',
      'three@example.test',
    ])
    expect(send.mock.calls[0]![0]).toMatchObject(content)
  })

  it('keeps sending after one address is rejected', async () => {
    send.mockImplementation(async ({ to }: { to: string }) => {
      if (to === 'bad@example.test') {
        throw Object.assign(new Error(`550 mailbox ${to} unavailable`), { code: 'EENVELOPE' })
      }
    })

    await expect(emailUsers(['u1', 'u2', 'u3'], content)).resolves.toBeUndefined()

    expect(send).toHaveBeenCalledTimes(3)
    expect(send.mock.calls[2]![0].to).toBe('three@example.test')
  })

  it('logs the user id and error code, never the address', async () => {
    send.mockRejectedValueOnce(
      Object.assign(new Error('550 mailbox one@example.test unavailable'), { code: 'EENVELOPE' })
    )

    await emailUsers(['u1'], content)

    const logged = (console.error as unknown as Mock).mock.calls.flat().map(String).join(' ')
    expect(logged).toContain('u1')
    expect(logged).toContain('EENVELOPE')
    expect(logged).not.toContain('@example.test')
  })

  it('does nothing for an empty list', async () => {
    await emailUsers([], content)
    expect(findMany).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
})
