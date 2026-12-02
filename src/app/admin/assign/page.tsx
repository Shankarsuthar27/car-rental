import type { Metadata } from 'next'
import Link from 'next/link'
import { Lock, ArrowLeft, Calendar } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PermissionGuard } from '@/components/admin/PermissionGuard'

export const metadata: Metadata = {
  title: 'Assign Car to Customer — JSD Admin',
}

export default async function AssignCarPage() {
  return (
    <div className="min-h-full bg-slate-50/50 dark:bg-background p-4 sm:p-6 md:p-8 flex items-center justify-center">
      <PermissionGuard permission="bookings.create">
        <div className="max-w-md w-full bg-card border border-border rounded-3xl p-6 sm:p-8 shadow-sm text-center space-y-4">
          <div className="w-14 h-14 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-600 flex items-center justify-center mx-auto">
            <Lock className="w-7 h-7" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-xl font-black text-foreground">Assign New Car is Locked</h1>
            <p className="text-xs text-muted-foreground leading-relaxed">
              Assigning new cars is currently locked. All existing bookings, vehicles, and previous data remain unchanged.
            </p>
          </div>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5 pt-2">
            <Link href="/admin/dashboard" className="w-full sm:w-auto">
              <Button variant="outline" size="sm" className="w-full h-9 px-4 rounded-xl text-xs font-semibold gap-1.5 cursor-pointer">
                <ArrowLeft className="w-3.5 h-3.5" /> Back to Dashboard
              </Button>
            </Link>
            <Link href="/admin/bookings?status=active" className="w-full sm:w-auto">
              <Button size="sm" className="w-full h-9 px-4 rounded-xl text-xs font-bold gap-1.5 bg-blue-600 hover:bg-blue-700 text-white cursor-pointer">
                <Calendar className="w-3.5 h-3.5" /> View Active Rentals
              </Button>
            </Link>
          </div>
        </div>
      </PermissionGuard>
    </div>
  )
}
