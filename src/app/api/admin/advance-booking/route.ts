import { NextResponse } from 'next/server'
import crypto from 'crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { getServerPermissionState } from '@/lib/server-permissions'
import { formatCustomer } from '@/lib/customers'

export async function GET() {
  try {
    const state = await getServerPermissionState()
    if (!state.role || state.role === 'customer') {
      return NextResponse.json({ error: 'Unauthorized: Admin session required.' }, { status: 403 })
    }

    const supabase = createAdminClient()

    const [vehiclesRes, customersRes, reservationsRes] = await Promise.all([
      supabase
        .from('vehicles')
        .select('id, brand, model, variant, registration_number, daily_rate, status, current_odometer')
        .not('status', 'in', '("inactive","maintenance")')
        .order('brand', { ascending: true }),
      supabase
        .from('customers')
        .select('id, customer_code, profile:profiles!customers_profile_id_fkey(full_name, phone, email)')
        .order('created_at', { ascending: false })
        .limit(100),
      supabase
        .from('bookings')
        .select(`
          id, booking_number, customer_id, vehicle_id, pickup_datetime, return_datetime,
          base_rental, grand_total, amount_paid, outstanding_amount, status, payment_status, notes, created_at,
          vehicle:vehicles(id, brand, model, registration_number, daily_rate),
          customer:customers(id, customer_code, profile:profiles!customers_profile_id_fkey(full_name, phone, email))
        `)
        .eq('status', 'confirmed')
        .order('pickup_datetime', { ascending: true }),
    ])

    const customers = (customersRes.data || []).map(formatCustomer)
    const reservations = (reservationsRes.data || []).map((r: any) => ({
      ...r,
      customer: r.customer ? formatCustomer(r.customer) : r.customer,
    }))

    return NextResponse.json({
      vehicles: vehiclesRes.data || [],
      customers,
      reservations,
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to load advance booking data'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const state = await getServerPermissionState()
    if (!state.role || state.role === 'customer') {
      return NextResponse.json({ error: 'Unauthorized: Admin session required.' }, { status: 403 })
    }

    const body = await req.json()
    const {
      vehicle_id,
      customer_id,
      customer_name,
      customer_phone,
      customer_email,
      pickup_datetime,
      return_datetime,
      advance_amount = 0,
      payment_method = 'upi',
      custom_total,
      driving_license_number = '',
      document_number = '',
      notes = '',
      inquiry_id,
    } = body

    if (!vehicle_id || !pickup_datetime || !return_datetime) {
      return NextResponse.json(
        { error: 'Vehicle, From Date & Time, and To Date & Time are required.' },
        { status: 400 }
      )
    }

    const pickupDate = new Date(pickup_datetime)
    const returnDate = new Date(return_datetime)
    if (Number.isNaN(pickupDate.getTime()) || Number.isNaN(returnDate.getTime())) {
      return NextResponse.json({ error: 'Invalid pickup or return date/time.' }, { status: 400 })
    }
    if (returnDate <= pickupDate) {
      return NextResponse.json(
        { error: 'Return Date & Time must be after Pickup Date & Time.' },
        { status: 400 }
      )
    }

    const supabase = createAdminClient()

    // 1. Fetch vehicle
    const { data: vehicle, error: vehicleErr } = await supabase
      .from('vehicles')
      .select('id, brand, model, registration_number, daily_rate, status, current_odometer')
      .eq('id', vehicle_id)
      .single()

    if (vehicleErr || !vehicle) {
      return NextResponse.json({ error: 'Selected vehicle not found.' }, { status: 404 })
    }

    const pickupIso = pickupDate.toISOString()
    const returnIso = returnDate.toISOString()

    // 2. Check overlapping bookings on this vehicle for the requested date range
    const { data: overlapping } = await supabase
      .from('bookings')
      .select('id, booking_number, pickup_datetime, return_datetime, status')
      .eq('vehicle_id', vehicle_id)
      .not('status', 'in', '("cancelled","rejected","no_show","completed")')
      .lt('pickup_datetime', returnIso)
      .gt('return_datetime', pickupIso)
      .limit(1)

    if (overlapping && overlapping.length > 0) {
      const conflict = overlapping[0]
      const cStart = new Date(conflict.pickup_datetime).toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
      })
      const cEnd = new Date(conflict.return_datetime).toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
      })
      return NextResponse.json(
        {
          error: `${vehicle.brand} ${vehicle.model} (${vehicle.registration_number}) is already booked/reserved from ${cStart} to ${cEnd} (${conflict.booking_number}).`,
        },
        { status: 409 }
      )
    }

    // 3. Resolve or create customer
    let resolvedCustomerId = typeof customer_id === 'string' && customer_id.trim() ? customer_id.trim() : null
    if (!resolvedCustomerId) {
      const cleanName = typeof customer_name === 'string' ? customer_name.trim() : ''
      const cleanPhone = typeof customer_phone === 'string' ? customer_phone.trim() : ''
      if (!cleanName || !cleanPhone) {
        return NextResponse.json(
          { error: 'Please select a customer or enter customer name and phone number.' },
          { status: 400 }
        )
      }

      // Check if a profile with this phone already exists
      const { data: existingProfile } = await supabase
        .from('profiles')
        .select('id')
        .eq('phone', cleanPhone)
        .maybeSingle()

      let profileId = existingProfile?.id
      if (!profileId) {
        const cleanEmail =
          typeof customer_email === 'string' && customer_email.trim()
            ? customer_email.trim().toLowerCase()
            : `customer-${Date.now()}@jsdjalore.in`
        const { data: authUser, error: authErr } = await supabase.auth.admin.createUser({
          email: cleanEmail,
          password: crypto.randomBytes(12).toString('hex'),
          email_confirm: true,
          user_metadata: { full_name: cleanName, phone: cleanPhone, role: 'customer' },
        })
        if (authErr || !authUser?.user?.id) {
          return NextResponse.json(
            { error: authErr?.message || 'Failed to create customer profile.' },
            { status: 400 }
          )
        }
        profileId = authUser.user.id
        await supabase.from('profiles').upsert({
          id: profileId,
          email: cleanEmail,
          full_name: cleanName,
          phone: cleanPhone,
          role: 'customer',
          is_active: true,
        })
      }

      const { data: existingCust } = await supabase
        .from('customers')
        .select('id')
        .eq('profile_id', profileId)
        .maybeSingle()

      if (existingCust?.id) {
        resolvedCustomerId = existingCust.id
      } else {
        const customerCode = `CUST-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`
        const { data: newCust, error: custErr } = await supabase
          .from('customers')
          .insert({
            profile_id: profileId,
            customer_code: customerCode,
            emergency_contact_name: cleanName,
            emergency_contact_phone: cleanPhone,
            city: 'Jalore',
            state: 'Rajasthan',
            country: 'India',
            kyc_status: 'pending',
          })
          .select('id')
          .single()

        if (custErr || !newCust) {
          return NextResponse.json(
            { error: custErr?.message || 'Failed to create customer record.' },
            { status: 400 }
          )
        }
        resolvedCustomerId = newCust.id
      }
    }

    // 4. Calculate rental amounts
    const diffMs = returnDate.getTime() - pickupDate.getTime()
    const rentalDays = Math.max(1, Math.ceil(diffMs / (1000 * 60 * 60 * 24)))
    const dailyRate = Number(vehicle.daily_rate || 0)
    const calculatedTotal = rentalDays * dailyRate
    const grandTotal =
      custom_total !== undefined && custom_total !== '' && Number(custom_total) > 0
        ? Math.round(Number(custom_total))
        : Math.round(calculatedTotal)

    const advancePaid = Math.max(0, Number(advance_amount) || 0)
    const outstandingAmount = Math.max(0, grandTotal - advancePaid)
    const paymentStatus =
      advancePaid >= grandTotal && grandTotal > 0
        ? 'paid'
        : advancePaid > 0
        ? 'partial'
        : 'pending'

    const bookingNumber = `RNT-ADV-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`
    const cleanDl = typeof driving_license_number === 'string' ? driving_license_number.trim().toUpperCase() : ''
    const cleanDoc = typeof document_number === 'string' ? document_number.trim() : ''
    const bookingNotes = [
      cleanDl ? `DL: ${cleanDl}` : '',
      cleanDoc ? `Doc/ID: ${cleanDoc}` : '',
      notes?.trim() || '',
    ]
      .filter(Boolean)
      .join(' • ') || 'Advance booking reserved on call'

    // 5. Insert confirmed advance booking
    const { data: booking, error: bookingErr } = await supabase
      .from('bookings')
      .insert({
        booking_number: bookingNumber,
        customer_id: resolvedCustomerId,
        vehicle_id,
        pickup_datetime: pickupIso,
        return_datetime: returnIso,
        base_rental: grandTotal,
        grand_total: grandTotal,
        amount_paid: advancePaid,
        outstanding_amount: outstandingAmount,
        status: 'confirmed',
        payment_status: paymentStatus,
        pickup_odometer: vehicle.current_odometer || 0,
        included_km: rentalDays * 300,
        notes: bookingNotes,
        admin_notes: 'Advance reservation created from Inquiry console',
      })
      .select(`
        id, booking_number, customer_id, vehicle_id, pickup_datetime, return_datetime,
        base_rental, grand_total, amount_paid, outstanding_amount, status, payment_status, notes, created_at,
        vehicle:vehicles(id, brand, model, registration_number, daily_rate),
        customer:customers(id, customer_code, profile:profiles!customers_profile_id_fkey(full_name, phone, email))
      `)
      .single()

    if (bookingErr || !booking) {
      return NextResponse.json(
        { error: bookingErr?.message || 'Failed to create advance booking.' },
        { status: 400 }
      )
    }

    // 6. Save Driving Licence / Document to kyc_documents if provided
    if (cleanDl && resolvedCustomerId) {
      const { data: existingDl } = await supabase
        .from('kyc_documents')
        .select('id')
        .eq('customer_id', resolvedCustomerId)
        .eq('document_type', 'driving_license')
        .maybeSingle()

      if (existingDl?.id) {
        await supabase
          .from('kyc_documents')
          .update({ document_number: cleanDl })
          .eq('id', existingDl.id)
      } else {
        await supabase.from('kyc_documents').insert({
          customer_id: resolvedCustomerId,
          document_type: 'driving_license',
          document_number: cleanDl,
          document_url: '',
          status: 'pending',
        })
      }
    }

    // 7. Record advance payment in payments table
    if (advancePaid > 0) {
      await supabase.from('payments').insert({
        booking_id: booking.id,
        customer_id: resolvedCustomerId,
        amount: advancePaid,
        payment_method: payment_method || 'upi',
        payment_type: 'rental',
        status: 'completed',
        paid_at: new Date().toISOString(),
        notes: `Advance payment on call for ${bookingNumber}`,
      })
    }

    // 7. Mark vehicle reserved if booking starts within 24 hours and vehicle is available
    const hoursUntilPickup = (pickupDate.getTime() - Date.now()) / (1000 * 60 * 60)
    if (hoursUntilPickup <= 24 && vehicle.status === 'available') {
      await supabase.from('vehicles').update({ status: 'reserved' }).eq('id', vehicle_id)
    }

    // 8. If opened from an inquiry notification, mark inquiry accepted & link booking_id
    if (typeof inquiry_id === 'string' && inquiry_id.trim()) {
      const { data: notif } = await supabase
        .from('notifications')
        .select('id, data')
        .eq('id', inquiry_id.trim())
        .maybeSingle()

      if (notif) {
        const prevData =
          notif.data && typeof notif.data === 'object'
            ? (notif.data as Record<string, unknown>)
            : {}
        await supabase
          .from('notifications')
          .update({
            is_read: true,
            read_at: new Date().toISOString(),
            data: {
              ...prevData,
              inquiry_status: 'accepted',
              booking_id: booking.id,
              booking_number: bookingNumber,
              ...(cleanDl ? { driving_license_number: cleanDl } : {}),
              ...(cleanDoc ? { document_number: cleanDoc } : {}),
              reviewed_at: new Date().toISOString(),
            },
          })
          .eq('id', notif.id)
      }
    }

    return NextResponse.json({
      success: true,
      reservation: {
        ...booking,
        customer: (booking as any).customer ? formatCustomer((booking as any).customer) : null,
      },
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to create advance booking'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

export async function PATCH(req: Request) {
  try {
    const state = await getServerPermissionState()
    if (!state.role || state.role === 'customer') {
      return NextResponse.json({ error: 'Unauthorized: Admin session required.' }, { status: 403 })
    }

    const body = await req.json()
    const bookingId = typeof body?.booking_id === 'string' ? body.booking_id.trim() : ''
    const action = body?.action === 'cancel' || body?.action === 'start_trip' ? body.action : null

    if (!bookingId || !action) {
      return NextResponse.json({ error: 'Booking ID and valid action are required.' }, { status: 400 })
    }

    const supabase = createAdminClient()
    const { data: existing, error: fetchErr } = await supabase
      .from('bookings')
      .select('id, vehicle_id, status')
      .eq('id', bookingId)
      .single()

    if (fetchErr || !existing) {
      return NextResponse.json({ error: 'Reservation not found.' }, { status: 404 })
    }

    if (action === 'cancel') {
      const { error: cancelErr } = await supabase
        .from('bookings')
        .update({
          status: 'cancelled',
          cancelled_at: new Date().toISOString(),
          cancellation_reason: 'Advance reservation cancelled by admin',
        })
        .eq('id', bookingId)

      if (cancelErr) {
        return NextResponse.json({ error: cancelErr.message }, { status: 400 })
      }

      // Free vehicle if it was marked reserved and has no other active/upcoming confirmed trip right now
      const { data: vehicle } = await supabase
        .from('vehicles')
        .select('id, status')
        .eq('id', existing.vehicle_id)
        .maybeSingle()

      if (vehicle?.status === 'reserved') {
        await supabase.from('vehicles').update({ status: 'available' }).eq('id', vehicle.id)
      }

      return NextResponse.json({ success: true })
    }

    // start_trip
    const { error: startErr } = await supabase
      .from('bookings')
      .update({
        status: 'active',
        actual_pickup_datetime: new Date().toISOString(),
      })
      .eq('id', bookingId)

    if (startErr) {
      return NextResponse.json({ error: startErr.message }, { status: 400 })
    }

    await supabase.from('vehicles').update({ status: 'rented' }).eq('id', existing.vehicle_id)

    return NextResponse.json({ success: true })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to update reservation'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
