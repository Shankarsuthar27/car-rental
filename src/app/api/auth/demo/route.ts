import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'

export async function POST(req: Request) {
  try {
    if (process.env.NODE_ENV !== 'development') {
      return NextResponse.json({ success: false, error: 'Demo login is unavailable.' }, { status: 404 })
    }
    const { role } = await req.json()
    if (role === 'admin') {
      return NextResponse.json({ success: false, error: 'Use normal login for the administrator account.' }, { status: 403 })
    }
    const userRole = 'customer'
    const email = process.env.DEMO_CUSTOMER_EMAIL || ''
    const password = process.env.DEMO_CUSTOMER_PASSWORD || ''
    const fullName = 'Rahul Sharma'

    const ownerEmails = ['jalorecarrentel@gmail.com', process.env.OWNER_EMAIL, process.env.ADMIN_EMAIL]
    if (ownerEmails.some(owner => owner && owner.trim().toLowerCase() === email.trim().toLowerCase())) {
      return NextResponse.json({ success: false, error: 'Use normal login for the administrator account.' }, { status: 403 })
    }

    if (!email || !password) {
      return NextResponse.json(
        { success: false, error: 'Demo credentials are not configured in environment variables.' },
        { status: 500 }
      )
    }

    try {
      const supabase = createAdminClient()

      // Attempt to create / ensure user exists in Supabase
      const { data: newUser, error: createError } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { full_name: fullName },
      })

      let userId = newUser?.user?.id

      if (!userId && createError) {
        const { data, error } = await supabase.auth.signInWithPassword({ email, password })
        if (error || !data.user) {
          return NextResponse.json({ success: false, error: 'Demo login unavailable.' }, { status: 403 })
        }
        userId = data.user.id
      }

      if (userId) {
        await supabase.from('profiles').upsert(
          {
            id: userId,
            email,
            full_name: fullName,
            role: userRole,
            is_active: true,
          },
          { onConflict: 'id' }
        )

        const { data: existingCustomer } = await supabase
          .from('customers')
          .select('id')
          .eq('profile_id', userId)
          .single()

        if (!existingCustomer) {
          await supabase.from('customers').insert({
            profile_id: userId,
            customer_code: 'CUST-DEMO-001',
            city: 'Jalore',
            state: 'Rajasthan',
            kyc_status: 'verified',
          })
        }
      }
    } catch (e) {
      console.warn('Demo login failed:', e)
      return NextResponse.json({ success: false, error: 'Demo login unavailable.' }, { status: 503 })
    }

    const response = NextResponse.json({
      success: true,
      email,
      role: userRole,
    })

    // Set demo role cookie (valid for 7 days)
    response.cookies.set('driveease_demo_role', userRole, {
      path: '/',
      httpOnly: false,
      maxAge: 60 * 60 * 24 * 7,
      sameSite: 'lax',
    })

    return response
  } catch (error) {
    console.error('Demo auth error:', error)
    return NextResponse.json(
      { error: (error as Error).message || 'Failed to setup demo account' },
      { status: 500 }
    )
  }
}
