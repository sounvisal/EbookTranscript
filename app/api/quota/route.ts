import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { checkUserQuota } from '@/lib/quota'

export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const quota = await checkUserQuota(
      session.user.id,
      session.user.email,
      session.user.role,
      0
    )

    return NextResponse.json(
      {
        available: true,
        isAdmin: quota.isAdmin,
        usedMinutes: quota.usedMinutes,
        limitMinutes: quota.isAdmin ? null : quota.limitMinutes,
        remainingMinutes: quota.isAdmin ? null : quota.remainingMinutes
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error) {
    console.warn('[Quota API] Unable to load quota:', error)
    return NextResponse.json(
      { available: false },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    )
  }
}
