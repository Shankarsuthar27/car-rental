import type { SupabaseClient } from '@supabase/supabase-js'
import { hashPassword } from './password-hash'

const RESERVED_OWNER_IDS = new Set(['jalorecarrentel@gmail.com', 'jalorecarrentel',
  (process.env.OWNER_EMAIL || process.env.ADMIN_EMAIL || '').trim().toLowerCase()])

/**
 * Deduplicate login identifiers (email, username, short username, employee code)
 * before upserting into `system_auth_credentials` so PostgreSQL never sees duplicate
 * conflict keys in a single `ON CONFLICT DO UPDATE` batch.
 */
export async function upsertStaffCredentials(
  supabaseAdmin: SupabaseClient,
  password: string,
  accountEmail: string,
  rawIdentifiers: Array<string | null | undefined>
) {
  const uniqueIds = Array.from(
    new Set(
      rawIdentifiers
        .filter((v): v is string => Boolean(v && v.trim()))
        .map(v => v.trim().toLowerCase())
        .filter(v => !RESERVED_OWNER_IDS.has(v))
    )
  )

  if (uniqueIds.length === 0 || RESERVED_OWNER_IDS.has(accountEmail)) {
    throw new Error('At least one valid login identifier is required.')
  }

  const nowIso = new Date().toISOString()
  const passwordHash = await hashPassword(password)
  const records = uniqueIds.map(identifier => ({
    email: identifier,
    account_email: accountEmail,
    password_hash: passwordHash,
    updated_at: nowIso,
  }))

  return supabaseAdmin
    .from('system_auth_credentials')
    .upsert(records, { onConflict: 'email' })
}
