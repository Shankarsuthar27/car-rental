import { NextResponse } from 'next/server'
import crypto from 'crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkServerPermission } from '@/lib/server-permissions'

const BUCKET_NAME = 'vehicle-images'

async function ensurePublicBucket(supabase: ReturnType<typeof createAdminClient>) {
  const { data: buckets } = await supabase.storage.listBuckets()
  const exists = (buckets || []).some((b) => b.name === BUCKET_NAME)
  if (!exists) {
    await supabase.storage.createBucket(BUCKET_NAME, {
      public: true,
      fileSizeLimit: 5 * 1024 * 1024,
      allowedMimeTypes: ['image/webp', 'image/jpeg', 'image/png', 'image/avif'],
    })
  }
}

export async function POST(req: Request) {
  try {
    const allowed = await checkServerPermission('vehicles.manage')
    if (!allowed) {
      return NextResponse.json(
        { error: 'Unauthorized: You do not have permission to upload vehicle images.' },
        { status: 403 }
      )
    }

    const formData = await req.formData()
    const file = formData.get('file') as File | null
    if (!file) {
      return NextResponse.json({ error: 'No image file provided.' }, { status: 400 })
    }

    const mime = file.type || 'image/webp'
    if (!mime.startsWith('image/')) {
      return NextResponse.json({ error: 'Invalid file type. Image required.' }, { status: 400 })
    }

    const ext =
      mime === 'image/png'
        ? 'png'
        : mime === 'image/jpeg'
        ? 'jpg'
        : mime === 'image/avif'
        ? 'avif'
        : 'webp'

    const fileName = `${crypto.randomUUID()}.${ext}`
    const arrayBuffer = await file.arrayBuffer()
    const buffer = Buffer.from(arrayBuffer)

    const supabase = createAdminClient()
    await ensurePublicBucket(supabase)

    const { error: uploadErr } = await supabase.storage
      .from(BUCKET_NAME)
      .upload(fileName, buffer, {
        contentType: mime,
        cacheControl: '31536000',
        upsert: false,
      })

    if (uploadErr) {
      return NextResponse.json({ error: uploadErr.message }, { status: 400 })
    }

    const { data: publicUrlData } = supabase.storage
      .from(BUCKET_NAME)
      .getPublicUrl(fileName)

    return NextResponse.json({
      success: true,
      url: publicUrlData.publicUrl,
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to upload image'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
