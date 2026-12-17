import { createHash, timingSafeEqual } from 'node:crypto'
import { compare, hash, truncates } from 'bcryptjs'

export function hashPassword(password: string) {
  if (truncates(password)) throw new Error('Password exceeds the 72-byte limit.')
  return hash(password, 12)
}

export async function matchesPassword(password: string, identifier: string, stored: string) {
  if (stored.startsWith('$2')) return !truncates(password) && compare(password, stored)
  // Read existing installations' hashes until the next credential rotation.
  if (!/^[a-f0-9]{64}$/.test(stored)) return false
  const legacySalt = process.env.SUPABASE_SERVICE_ROLE_KEY || 'driveease_secure_salt_2026'
  const digest = createHash('sha256').update(`${password}:${identifier}:${legacySalt}`).digest()
  return timingSafeEqual(digest, Buffer.from(stored, 'hex'))
}
