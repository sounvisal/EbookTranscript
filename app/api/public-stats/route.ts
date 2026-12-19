import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { MAX_MEDIA_UPLOAD_MB } from '@/lib/uploadLimits'
import { DAILY_FREE_QUOTA_MINUTES } from '@/lib/quota'

export const dynamic = 'force-dynamic'

type PublicStatsPayload = {
  live: boolean
  transcriptCount: number
  audioHours: number
  successRate: number | null
  maxUploadMb: number
  dailyFreeQuotaMinutes: number
  updatedAt: string
}

const CACHE_TTL_MS = 5 * 60 * 1000
let cachedStats: { data: PublicStatsPayload; expiresAt: number } | null = null

export async function GET() {
  const now = Date.now()
  if (cachedStats && cachedStats.expiresAt > now) {
    return NextResponse.json(cachedStats.data, {
      status: 200,
      headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' }
    })
  }

  try {
    const txAgg = await prisma.transcript.aggregate({
      _count: { _all: true },
      _sum: { duration: true }
    })

    let metricDurationSeconds = 0
    let successRate: number | null = null
    try {
      const [metricAgg, successCount, totalCount] = await Promise.all([
        prisma.usageMetric.aggregate({ _sum: { durationSeconds: true } }),
        prisma.usageMetric.count({ where: { status: 'success' } }),
        prisma.usageMetric.count({ where: { status: { in: ['success', 'error'] } } })
      ])
      metricDurationSeconds = metricAgg._sum.durationSeconds || 0
      if (totalCount > 0) {
        successRate = Number(((successCount / totalCount) * 100).toFixed(1))
      }
    } catch {
      // Compatible with schemas where UsageMetric may be unavailable
    }

    const totalSeconds = Math.max(txAgg._sum.duration || 0, metricDurationSeconds)
    const audioHours = Number((totalSeconds / 3600).toFixed(1))

    const data: PublicStatsPayload = {
      live: true,
      transcriptCount: txAgg._count._all,
      audioHours,
      successRate,
      maxUploadMb: MAX_MEDIA_UPLOAD_MB,
      dailyFreeQuotaMinutes: DAILY_FREE_QUOTA_MINUTES,
      updatedAt: new Date().toISOString()
    }

    cachedStats = { data, expiresAt: now + CACHE_TTL_MS }

    return NextResponse.json(data, {
      status: 200,
      headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' }
    })
  } catch (error) {
    console.warn('[Public Stats] Unable to query aggregate stats:', error)
    return NextResponse.json(
      {
        live: false,
        transcriptCount: 0,
        audioHours: 0,
        successRate: null,
        maxUploadMb: MAX_MEDIA_UPLOAD_MB,
        dailyFreeQuotaMinutes: DAILY_FREE_QUOTA_MINUTES,
        updatedAt: new Date().toISOString()
      } satisfies PublicStatsPayload,
      {
        status: 200,
        headers: { 'Cache-Control': 'public, s-maxage=60' }
      }
    )
  }
}
