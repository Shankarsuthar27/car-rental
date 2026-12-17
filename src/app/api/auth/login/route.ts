import { NextResponse } from 'next/server'
import { PasswordResetService } from '@/services/PasswordResetService'
import { createAdminClient } from '@/lib/supabase/admin'

export async function POST(req: Request) {
  try {
    const { email, password } = await req.json()

    if (typeof email !== 'string' || !email.trim() || typeof password !== 'string' || !password) {
      return NextResponse.json(
        { success: false, message: 'Email and password are required.' },
        { status: 400 }
      )
    }

    const cleanEmail = email.trim().toLowerCase()

    // 1. Check against active credentials (persistent in system_auth_credentials table)
    const isLocalValid = await PasswordResetService.validateCredentials(cleanEmail, password)

    if (isLocalValid) {
      // Check if this is the master owner or a team member/manager
      const isMasterAdmin =
        cleanEmail === 'jalorecarrentel@gmail.com' ||
        cleanEmail === 'jalorecarrentel' ||
        cleanEmail === 'ss2137789@gmail.com'

      let userRole = isMasterAdmin ? 'super_admin' : 'staff'
      let userPermissions: string[] = isMasterAdmin ? ['*'] : []
      let fullName = isMasterAdmin ? 'Administrator' : 'Staff Member'

      if (!isMasterAdmin) {
        try {
          const supabase = createAdminClient()
          const { data: employees } = await supabase
            .from('employees')
            .select('*')
            .eq('is_active', true)

          const cleanNoSpace = cleanEmail.replace(/[^a-z0-9]/g, '')

          const matchedEmp = (employees || []).find((emp) => {
            if (emp.emergency_contact) {
              try {
                const meta = JSON.parse(emp.emergency_contact)
                const u = meta.username?.toLowerCase()
                const em = meta.email?.toLowerCase()
                const fn = meta.full_name?.toLowerCase().replace(/[^a-z0-9]/g, '')
                const su = meta.short_username?.toLowerCase()

                if (em === cleanEmail || u === cleanEmail || su === cleanEmail) return true
                if (fn && (fn === cleanNoSpace || cleanNoSpace.startsWith(fn) || fn.startsWith(cleanNoSpace))) return true
              } catch {}
            }
            if (emp.employee_code?.toLowerCase() === cleanEmail) return true
            if (emp.id === cleanEmail) return true
            return false
          })

          if (matchedEmp) {
            userRole = matchedEmp.designation || 'branch_manager'
            userPermissions = Array.isArray(matchedEmp.permissions) ? matchedEmp.permissions : []
            try {
              const meta = JSON.parse(matchedEmp.emergency_contact)
              fullName = meta.full_name || 'Staff Member'
            } catch {
              fullName = 'Staff Member'
            }
          }
        } catch (dbErr) {
          console.warn('[Login Auth] Employee lookup error:', dbErr)
        }
      }

      const response = NextResponse.json({
        success: true,
        redirect: '/admin/dashboard',
        message: 'Login successful.',
        role: userRole,
        permissions: userPermissions,
        name: fullName,
      })

      const sessionMaxAgeSeconds = 2 * 60 * 60 // 2 hours
      const sessionExpiresAt = String(Date.now() + sessionMaxAgeSeconds * 1000)

      // Set auth session cookies (auto-expire after 2 hours)
      response.cookies.set('driveease_demo_role', userRole, {
        path: '/',
        maxAge: sessionMaxAgeSeconds,
        sameSite: 'lax',
        httpOnly: false,
      })
      response.cookies.set('driveease_user_permissions', encodeURIComponent(JSON.stringify(userPermissions)), {
        path: '/',
        maxAge: sessionMaxAgeSeconds,
        sameSite: 'lax',
        httpOnly: false,
      })
      response.cookies.set('driveease_user_name', encodeURIComponent(fullName), {
        path: '/',
        maxAge: sessionMaxAgeSeconds,
        sameSite: 'lax',
        httpOnly: false,
      })
      response.cookies.set('driveease_user_email', encodeURIComponent(cleanEmail), {
        path: '/',
        maxAge: sessionMaxAgeSeconds,
        sameSite: 'lax',
        httpOnly: false,
      })
      response.cookies.set('driveease_session_expires', sessionExpiresAt, {
        path: '/',
        maxAge: sessionMaxAgeSeconds,
        sameSite: 'lax',
        httpOnly: false,
      })

      return response
    }

    // Invalid credentials (database-only authentication)
    return NextResponse.json(
      {
        success: false,
        message: 'Access Denied: Invalid administrator credentials. Only authorized staff can access the admin panel.',
      },
      { status: 401 }
    )
  } catch (error) {
    console.error('[API/auth/login] Error:', error)
    return NextResponse.json(
      { success: false, message: 'Authentication failed. Please try again.' },
      { status: 500 }
    )
  }
}
