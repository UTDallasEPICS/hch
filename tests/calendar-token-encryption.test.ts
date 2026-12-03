import { describe, expect, it, beforeEach } from 'vitest'
import { decryptToken, encryptToken } from '../server/utils/calendar-token-encryption'

describe('calendar token encryption', () => {
  beforeEach(() => {
    process.env.CALENDAR_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
  })

  it('round trips tokens with AES-256-GCM', () => {
    expect(decryptToken(encryptToken('google-access-token'))).toBe('google-access-token')
  })

  it('uses a fresh IV for each ciphertext', () => {
    const first = encryptToken('same-token')
    const second = encryptToken('same-token')
    expect(first).not.toBe(second)
    expect(decryptToken(first)).toBe('same-token')
    expect(decryptToken(second)).toBe('same-token')
  })

  it('rejects tampered tokens', () => {
    const encrypted = encryptToken('sensitive-token')
    const parts = encrypted.split(':')
    const tamperedBytes = Buffer.from(parts[2], 'base64')
    tamperedBytes[0] ^= 1
    parts[2] = tamperedBytes.toString('base64')

    expect(() => decryptToken(parts.join(':'))).toThrow(/tampered|Malformed/)
  })

  it('requires a 32-byte base64 key', () => {
    process.env.CALENDAR_TOKEN_ENCRYPTION_KEY = Buffer.alloc(16, 3).toString('base64')

    expect(() => encryptToken('token')).toThrow(/32-byte key/)
  })
})
