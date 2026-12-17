import crypto from 'crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { NotificationService } from './NotificationService'

interface MemoryOtpRecord {
  email: string
  otpHash: string
  expiresAt: number
  attempts: number
  verifiedAt: number | null
  resetTokenHash: string | null
  resetTokenExpiresAt: number | null
  createdAt: number
}

// Global active credentials store to survive module reloads
const globalForAuth = globalThis as unknown as {
  adminCredentialsStore?: Map<string, string>
  memoryStore?: Map<string, MemoryOtpRecord>
  rateLimitStore?: Map<string, number[]>
}

const adminCredentialsStore =
  globalForAuth.adminCredentialsStore || new Map<string, string>()

const memoryStore =
  globalForAuth.memoryStore || new Map<string, MemoryOtpRecord>()

const rateLimitStore =
  globalForAuth.rateLimitStore || new Map<string, number[]>()

if (!globalForAuth.adminCredentialsStore) {
  globalForAuth.adminCredentialsStore = adminCredentialsStore
}

if (!globalForAuth.memoryStore) {
  globalForAuth.memoryStore = memoryStore
}

if (!globalForAuth.rateLimitStore) {
  globalForAuth.rateLimitStore = rateLimitStore
}

const SALT = process.env.SUPABASE_SERVICE_ROLE_KEY || 'driveease_secure_salt_2026'
const OTP_EXPIRY_MS = (Number(process.env.OTP_EXPIRY_MINUTES) || 10) * 60 * 1000
const RESET_TOKEN_EXPIRY_MS = (Number(process.env.RESET_TOKEN_EXPIRY_MINUTES) || 15) * 60 * 1000
const MAX_ATTEMPTS = 5
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000 // 10 minutes
const MAX_OTP_REQUESTS_PER_WINDOW = 4

function hashValue(value: string, email: string): string {
  return crypto
    .createHash('sha256')
    .update(`${value}:${email}:${SALT}`)
    .digest('hex')
}

const OWNER_ADMIN_EMAIL = 'jalorecarrentel@gmail.com'
const OWNER_RECOVERY_EMAIL = (process.env.OWNER_EMAIL || process.env.ADMIN_EMAIL || 'ss2137789@gmail.com').trim().toLowerCase()

function canonicalEmail(rawEmail: string): string {
  const normalized = rawEmail.trim().toLowerCase()
  return normalized === 'jalorecarrentel' ? OWNER_ADMIN_EMAIL : normalized
}

export class PasswordResetService {
  /**
   * Check whether a user has an updated/stored password in the DB or memory store.
   * When true, login must ONLY accept that updated password (no fallback to default or stale Auth passwords).
   */
  static async hasStoredPassword(rawEmail: string): Promise<boolean> {
    const email = canonicalEmail(rawEmail)
    if (adminCredentialsStore.has(email)) {
      return true
    }

    const emailsToCheck =
      email === OWNER_ADMIN_EMAIL && OWNER_RECOVERY_EMAIL !== OWNER_ADMIN_EMAIL
        ? [OWNER_ADMIN_EMAIL, OWNER_RECOVERY_EMAIL]
        : [email]

    try {
      const supabase = createAdminClient()
      const { data, error } = await supabase
        .from('system_auth_credentials')
        .select('password_hash')
        .in('email', emailsToCheck)

      if (!error && data && data.some(row => Boolean(row.password_hash))) {
        return true
      }
    } catch (err) {
      console.warn('[PasswordResetService] DB password existence check note:', err)
    }

    return false
  }

  /**
   * Validate login credentials against persistent database and updated passwords
   */
  static async validateCredentials(rawEmail: string, rawPassword: string): Promise<boolean> {
    const email = canonicalEmail(rawEmail)
    const password = rawPassword.trim()

    // 1. Check persistent Supabase database table (system_auth_credentials)
    const emailsToCheck =
      email === OWNER_ADMIN_EMAIL && OWNER_RECOVERY_EMAIL !== OWNER_ADMIN_EMAIL
        ? [OWNER_ADMIN_EMAIL, OWNER_RECOVERY_EMAIL]
        : [email]

    try {
      const supabase = createAdminClient()
      const { data, error } = await supabase
        .from('system_auth_credentials')
        .select('email, password_hash, updated_at')
        .in('email', emailsToCheck)

      if (!error && data && data.length > 0) {
        // Use the most recently updated credential row so only the latest password is valid
        const latestRow = data
          .filter(row => Boolean(row.password_hash))
          .sort((a, b) => new Date(b.updated_at || 0).getTime() - new Date(a.updated_at || 0).getTime())[0]

        if (latestRow) {
          const inputHash = hashValue(password, latestRow.email)
          return latestRow.password_hash === inputHash
        }
      }
    } catch (err) {
      console.warn('[PasswordResetService] DB credentials check note:', err)
    }

    // 2. Check memory store
    const currentMemoryPassword = adminCredentialsStore.get(email)
    if (currentMemoryPassword) {
      return currentMemoryPassword === password
    }

    // 3. Fallback: Default administrator credentials (only when no updated password exists)
    

    return false
  }

  /**
   * Update stored credentials directly
   */
  static setPassword(rawEmail: string, newPassword: string): void {
    const email = canonicalEmail(rawEmail)
    adminCredentialsStore.set(email, newPassword.trim())
  }

  /**
   * Check rate-limit for OTP generation per email
   */
  private static checkRateLimit(email: string): boolean {
    const now = Date.now()
    const timestamps = (rateLimitStore.get(email) || []).filter(
      t => now - t < RATE_LIMIT_WINDOW_MS
    )
    if (timestamps.length >= MAX_OTP_REQUESTS_PER_WINDOW) {
      return false
    }
    timestamps.push(now)
    rateLimitStore.set(email, timestamps)
    return true
  }

  /**
   * Mask email for secure UI display (e.g. ss2137789@gmail.com -> s****9@gmail.com)
   */
  static maskEmail(email: string): string {
    if (!email || !email.includes('@')) return '******'
    const [local, domain] = email.split('@')
    if (local.length <= 2) {
      return `${local[0]}***@${domain}`
    }
    const firstChar = local[0]
    const lastChar = local[local.length - 1]
    return `${firstChar}${'*'.repeat(Math.min(local.length - 2, 5))}${lastChar}@${domain}`
  }

  /**
   * Request 6-digit OTP and send via email
   */
  static async requestOtp(rawEmail: string): Promise<{ success: boolean; message: string; cooldownSeconds?: number }> {
    const email = canonicalEmail(rawEmail)
    if (!email || !email.includes('@')) {
      return { success: false, message: 'Please enter a valid email address.' }
    }

    // Rate Limit Check
    if (!this.checkRateLimit(email)) {
      return {
        success: false,
        message: 'Too many OTP requests. Please wait a few minutes before trying again.',
      }
    }

    // Check Cooldown (at least 45 seconds between resends)
    const existing = memoryStore.get(email)
    if (existing && Date.now() - existing.createdAt < 45 * 1000) {
      const remainingSeconds = Math.ceil((45 * 1000 - (Date.now() - existing.createdAt)) / 1000)
      return {
        success: false,
        message: `Please wait ${remainingSeconds}s before requesting a new OTP.`,
        cooldownSeconds: remainingSeconds,
      }
    }

    // Generate secure 6-digit OTP
    const otp = crypto.randomInt(100000, 999999).toString()
    const otpHash = hashValue(otp, email)
    const now = Date.now()
    const expiresAt = now + OTP_EXPIRY_MS

    // Save in Memory Store
    memoryStore.set(email, {
      email,
      otpHash,
      expiresAt,
      attempts: 0,
      verifiedAt: null,
      resetTokenHash: null,
      resetTokenExpiresAt: null,
      createdAt: now,
    })

    // Also persist in Supabase if table exists
    try {
      const supabase = createAdminClient()
      await supabase.from('password_resets').insert({
        email,
        otp_hash: otpHash,
        expires_at: new Date(expiresAt).toISOString(),
        attempts: 0,
      })
    } catch (e) {
      // Fallback to memory
    }

    // Send Email via Resend
    await NotificationService.notifyPasswordResetOtp(email, otp, 10)

    return {
      success: true,
      message: 'If an account exists with this email, a 6-digit verification code has been sent.',
    }
  }

  /**
   * Verify 6-digit OTP and issue single-use Reset Token
   */
  static async verifyOtp(rawEmail: string, rawOtp: string): Promise<{
    success: boolean
    message: string
    resetToken?: string
    remainingAttempts?: number
  }> {
    const email = canonicalEmail(rawEmail)
    const otp = rawOtp.trim()

    if (!email || !otp || otp.length !== 6) {
      return { success: false, message: 'Please provide a valid 6-digit code.' }
    }

    const computedHash = hashValue(otp, email)
    const now = Date.now()

    // 1. Check in Supabase password_resets table first
    try {
      const supabase = createAdminClient()
      const { data: dbRecord } = await supabase
        .from('password_resets')
        .select('*')
        .eq('email', email)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (dbRecord) {
        if (new Date(dbRecord.expires_at).getTime() < now) {
          return { success: false, message: 'This verification code has expired. Please request a new OTP.' }
        }

        if (dbRecord.attempts >= MAX_ATTEMPTS) {
          return { success: false, message: 'Maximum attempts exceeded. Please request a new OTP.' }
        }

        const isMatch = dbRecord.otp_hash === computedHash

        if (!isMatch) {
          const newAttempts = (dbRecord.attempts || 0) + 1
          await supabase.from('password_resets').update({ attempts: newAttempts }).eq('id', dbRecord.id)
          const remaining = MAX_ATTEMPTS - newAttempts
          return {
            success: false,
            message: `Invalid code. ${remaining} attempt${remaining > 1 ? 's' : ''} remaining.`,
            remainingAttempts: remaining,
          }
        }

        // Valid! Generate reset token
        const resetToken = crypto.randomBytes(32).toString('hex')
        const resetTokenHash = hashValue(resetToken, email)
        const resetTokenExpiresAt = new Date(now + RESET_TOKEN_EXPIRY_MS).toISOString()

        await supabase.from('password_resets').update({
          verified_at: new Date().toISOString(),
          reset_token_hash: resetTokenHash,
          reset_token_expires_at: resetTokenExpiresAt,
        }).eq('id', dbRecord.id)

        // Also sync memory record
        memoryStore.set(email, {
          email,
          otpHash: dbRecord.otp_hash,
          expiresAt: new Date(dbRecord.expires_at).getTime(),
          attempts: 0,
          verifiedAt: now,
          resetTokenHash,
          resetTokenExpiresAt: now + RESET_TOKEN_EXPIRY_MS,
          createdAt: new Date(dbRecord.created_at).getTime(),
        })

        return {
          success: true,
          message: 'OTP verified successfully.',
          resetToken,
        }
      }
    } catch (err) {
      console.warn('[PasswordResetService] DB OTP verify fallback to memory:', err)
    }

    // 2. Fallback to Memory Store
    const record = memoryStore.get(email)

    if (!record) {
      return {
        success: false,
        message: 'No active OTP request found. Please request a new code.',
      }
    }

    if (now > record.expiresAt) {
      memoryStore.delete(email)
      return {
        success: false,
        message: 'This verification code has expired. Please request a new OTP.',
      }
    }

    if (record.attempts >= MAX_ATTEMPTS) {
      memoryStore.delete(email)
      return {
        success: false,
        message: 'Too many incorrect attempts. For security, this OTP has been invalidated. Please request a new one.',
      }
    }

    const isValid = crypto.timingSafeEqual(
      Buffer.from(computedHash, 'hex'),
      Buffer.from(record.otpHash, 'hex')
    )

    if (!isValid) {
      record.attempts += 1
      const remaining = MAX_ATTEMPTS - record.attempts
      if (remaining <= 0) {
        memoryStore.delete(email)
        return {
          success: false,
          message: 'Maximum attempts exceeded. Please request a new OTP.',
        }
      }
      return {
        success: false,
        message: `Invalid code. ${remaining} attempt${remaining > 1 ? 's' : ''} remaining.`,
        remainingAttempts: remaining,
      }
    }

    const resetToken = crypto.randomBytes(32).toString('hex')
    const resetTokenHash = hashValue(resetToken, email)
    const resetTokenExpiresAt = now + RESET_TOKEN_EXPIRY_MS

    record.verifiedAt = now
    record.resetTokenHash = resetTokenHash
    record.resetTokenExpiresAt = resetTokenExpiresAt

    return {
      success: true,
      message: 'OTP verified successfully.',
      resetToken,
    }
  }

  /**
   * Reset Password using verified Reset Token
   */
  static async resetPassword(
    resetToken: string,
    newPassword: string
  ): Promise<{ success: boolean; message: string }> {
    const cleanPassword = newPassword.trim()
    if (!resetToken || !cleanPassword) {
      return { success: false, message: 'Invalid request parameters.' }
    }

    if (cleanPassword.length < 8) {
      return { success: false, message: 'Password must be at least 8 characters long.' }
    }

    let matchingEmail: string | null = null
    const now = Date.now()

    // 1. Check Supabase password_resets table
    try {
      const supabase = createAdminClient()
      const { data: dbRecords } = await supabase
        .from('password_resets')
        .select('*')
        .not('reset_token_hash', 'is', null)

      if (dbRecords && dbRecords.length > 0) {
        for (const record of dbRecords) {
          if (record.reset_token_expires_at && new Date(record.reset_token_expires_at).getTime() >= now) {
            const testHash = hashValue(resetToken, record.email)
            if (testHash === record.reset_token_hash) {
              matchingEmail = record.email
              // Invalidate record in DB
              await supabase.from('password_resets').update({
                reset_token_hash: null,
                reset_token_expires_at: null,
              }).eq('id', record.id)
              break
            }
          }
        }
      }
    } catch (err) {
      console.warn('[PasswordResetService] DB reset lookup fallback to memory:', err)
    }

    // 2. Fallback to Memory Store lookup if not found in DB
    if (!matchingEmail) {
      for (const [email, record] of memoryStore.entries()) {
        if (
          record.resetTokenHash &&
          record.resetTokenExpiresAt &&
          now <= record.resetTokenExpiresAt
        ) {
          const testHash = hashValue(resetToken, email)
          if (
            testHash.length === record.resetTokenHash.length &&
            crypto.timingSafeEqual(Buffer.from(testHash, 'hex'), Buffer.from(record.resetTokenHash, 'hex'))
          ) {
            matchingEmail = email
            memoryStore.delete(email)
            break
          }
        }
      }
    }

    if (!matchingEmail) {
      return {
        success: false,
        message: 'Password reset session has expired or is invalid. Please start again.',
      }
    }

    const targetEmail = canonicalEmail(matchingEmail)
    const nowIso = new Date().toISOString()

    // If resetting via the owner's recovery email or owner admin email, update the owner admin credential too
    const emailsToPersist =
      targetEmail === OWNER_RECOVERY_EMAIL || targetEmail === OWNER_ADMIN_EMAIL
        ? Array.from(new Set([targetEmail, OWNER_ADMIN_EMAIL]))
        : [targetEmail]

    const records = emailsToPersist.map(em => ({
      email: em,
      password_hash: hashValue(cleanPassword, em),
      updated_at: nowIso,
    }))

    // 3. PERSIST new password in Supabase system_auth_credentials table
    try {
      const supabase = createAdminClient()
      const { error: upsertError } = await supabase
        .from('system_auth_credentials')
        .upsert(records, { onConflict: 'email' })

      if (upsertError) {
        console.error('[PasswordResetService] DB store error:', upsertError)
        return {
          success: false,
          message: 'Failed to store new password in database. Please try again.',
        }
      }

      // Clean up legacy short-alias row so only canonical admin email exists in DB
      if (emailsToPersist.includes(OWNER_ADMIN_EMAIL)) {
        await supabase
          .from('system_auth_credentials')
          .delete()
          .eq('email', 'jalorecarrentel')
      }
    } catch (err) {
      console.error('[PasswordResetService] DB store error:', err)
      return {
        success: false,
        message: 'Failed to store new password in database. Please try again.',
      }
    }

    // 4. Update memory store for current instance
    for (const em of emailsToPersist) {
      PasswordResetService.setPassword(em, cleanPassword)
    }

    // 5. Update password in Supabase Auth
    try {
      const supabase = createAdminClient()
      const { data: userList } = await supabase.auth.admin.listUsers()
      const targetUser = userList?.users?.find(
        u => u.email?.toLowerCase() === targetEmail
      )

      if (targetUser) {
        await supabase.auth.admin.updateUserById(targetUser.id, {
          password: cleanPassword,
        })
      } else {
        await supabase.auth.admin.createUser({
          email: targetEmail,
          password: cleanPassword,
          email_confirm: true,
          user_metadata: { full_name: 'Admin DriveEase' },
        })
      }
    } catch (err) {
      console.error('[PasswordResetService] Supabase Auth update note:', err)
    }

    return {
      success: true,
      message: 'Password reset successfully. You can now log in with your new password.',
    }
  }
}
