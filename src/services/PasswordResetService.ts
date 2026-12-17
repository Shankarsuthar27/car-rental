import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto'
import { hashPassword, matchesPassword } from '@/lib/password-hash'
import { createAdminClient } from '@/lib/supabase/admin'
import { NotificationService } from './NotificationService'

const ownerEmail = 'jalorecarrentel@gmail.com'
const recoveryEmail = 'ss2137789@gmail.com'
const otpMinutes = Number(process.env.OTP_EXPIRY_MINUTES) || 10
const tokenMinutes = Number(process.env.RESET_TOKEN_EXPIRY_MINUTES) || 15
const sentMessage = 'If an account exists with this email, a 6-digit verification code has been sent.'

function otpHash(email: string, otp: string) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) throw new Error('Password recovery is not configured.')
  return createHmac('sha256', key).update(`reset-otp:${email}:${otp}`).digest('hex')
}

function tokenHash(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

export class PasswordResetService {
  // Authenticate strictly against the database credential store (system_auth_credentials).
  static async validateCredentials(identifier: string, password: string): Promise<boolean> {
    const cleanId = identifier.trim().toLowerCase()
    const email = cleanId === 'jalorecarrentel' ? ownerEmail : cleanId
    const ids = [ownerEmail, recoveryEmail].includes(email) ? [ownerEmail, recoveryEmail] : [email]
    const { data, error } = await createAdminClient().from('system_auth_credentials')
      .select('email, password_hash').in('email', ids)
      .order('updated_at', { ascending: false }).limit(1).maybeSingle()
    if (error) throw new Error('Credential store is unavailable.')
    return data ? matchesPassword(password, data.email, data.password_hash) : false
  }

  static maskEmail(email: string) {
    const [local, domain] = email.trim().split('@')
    if (!local || !domain) return '******'
    return `${local[0]}***${local.length > 2 ? local.slice(-1) : ''}@${domain}`
  }

  static async requestOtp(rawEmail: string) {
    const email = rawEmail.trim().toLowerCase()
    const otp = randomInt(100000, 1000000).toString()
    const db = createAdminClient()
    const { data, error } = await db.rpc('begin_password_reset', {
      p_email: email, p_otp_hash: otpHash(email, otp), p_minutes: otpMinutes,
      p_owner: ownerEmail, p_recovery: recoveryEmail,
    })
    if (error) throw new Error('Password recovery is unavailable.')
    if (data.cooldown > 0) {
      return { success: false, message: `Please wait ${data.cooldown}s before requesting a new code.`, cooldownSeconds: data.cooldown }
    }
    if (data.send && !await NotificationService.notifyPasswordResetOtp(email, otp, otpMinutes)) {
      const { error: invalidateError } = await db.from('password_resets').delete().eq('id', data.id)
      if (invalidateError) throw new Error('Unable to cancel undelivered code.')
      throw new Error('Unable to send recovery email.')
    }
    return { success: true, message: sentMessage }
  }

  static async verifyOtp(rawEmail: string, otp: string) {
    const email = rawEmail.trim().toLowerCase()
    const invalid = 'Code is invalid or expired. Please request a new code.'
    if (!/^\d{6}$/.test(otp)) return { success: false, message: invalid }
    const token = randomBytes(32).toString('hex')
    const { data, error } = await createAdminClient().rpc('verify_password_reset_code', {
      p_email: email, p_otp_hash: otpHash(email, otp), p_token_hash: tokenHash(token),
      p_minutes: tokenMinutes,
    })
    if (error) throw new Error('Password recovery is unavailable.')
    if (data !== 5) return { success: false, message: invalid, remainingAttempts: Math.max(0, data) }
    return { success: true, message: 'OTP verified successfully.', resetToken: token }
  }

  static async resetPassword(token: string, password: string) {
    const invalid = { success: false, message: 'Password reset session is invalid or expired. Please start again.' }
    if (password.length < 8 || Buffer.byteLength(password) > 72) {
      return { success: false, message: 'Use at least 8 characters and at most 72 UTF-8 bytes.' }
    }
    if (!/^[a-f0-9]{64}$/.test(token)) return invalid
    const db = createAdminClient()
    const digest = tokenHash(token)
    // Avoid expensive password hashing for requests without a live token.
    const { data: record, error: lookupError } = await db.from('password_resets').select('id')
      .eq('reset_token_hash', digest).gt('reset_token_expires_at', new Date().toISOString()).maybeSingle()
    if (lookupError) throw new Error('Password recovery is unavailable.')
    if (!record) return invalid
    const { data, error } = await db.rpc('finish_password_reset', {
      p_token_hash: digest, p_password_hash: await hashPassword(password),
      p_owner: ownerEmail, p_recovery: recoveryEmail,
    })
    if (error) throw new Error('Password change was not confirmed.')
    return data ? { success: true, message: 'Password changed. You can now log in with your new password.' } : invalid
  }
}
