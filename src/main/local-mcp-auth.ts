import { createHmac, timingSafeEqual } from 'crypto'
export const isAuthNonce = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const authProof = (token: string, role: 'client' | 'server', client: string, server: string): string =>
  createHmac('sha256', Buffer.from(token, 'hex')).update(`${role}:${client}:${server}`).digest('hex')
export const matchesProof = (value: unknown, expected: string): boolean =>
  isAuthNonce(value) && timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(expected, 'hex'))
