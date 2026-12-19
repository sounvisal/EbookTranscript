import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { countTranscriptWords, getPlainTranscriptText, serializeTranscriptForStorage } from '@/lib/transcript'
import { getDatabaseCapabilities } from '@/lib/databaseCapabilities'

// Explicit selection keeps existing history readable before additive migrations.
const transcriptFields = {
  id: true, text: true, source: true, filename: true, duration: true,
  wordCount: true, language: true, createdAt: true, updatedAt: true, userId: true
} as const

const HISTORY_PAGE_SIZE = 15

export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized access' }, { status: 401 })
    }

    const { searchParams } = new URL(req.url)
    const id = searchParams.get('id')
    const schema = await getDatabaseCapabilities()

    if (id) {
      const transcript = await prisma.transcript.findFirst({
        where: { id, userId: session.user.id },
        select: { ...transcriptFields, ...(schema.jobs ? { job: { select: { id: true } } } : {}) }
      })

      if (!transcript) {
        return NextResponse.json({ error: 'Transcript not found' }, { status: 404 })
      }

      const cleanText = getPlainTranscriptText(transcript.text)

      return NextResponse.json({
        ...transcript,
        text: cleanText,
        rawText: transcript.text
      }, {
        status: 200,
        headers: { 'Cache-Control': 'no-store' }
      })
    }

    const requestedPage = Math.max(1, Number.parseInt(searchParams.get('page') || '1', 10) || 1)
    const searchQuery = searchParams.get('q')?.trim() || ''
    const languageFilter = searchParams.get('lang')?.trim() || ''
    const sourceFilter = searchParams.get('source')?.trim().toLowerCase() || ''

    const where: any = { userId: session.user.id }

    if (searchQuery) {
      where.OR = [
        { text: { contains: searchQuery, mode: 'insensitive' } },
        { filename: { contains: searchQuery, mode: 'insensitive' } },
        { source: { contains: searchQuery, mode: 'insensitive' } }
      ]
    }

    if (languageFilter && languageFilter !== 'all') {
      where.language = { equals: languageFilter, mode: 'insensitive' }
    }

    if (sourceFilter === 'telegram') {
      where.source = { startsWith: 'telegram', mode: 'insensitive' }
    } else if (sourceFilter === 'web') {
      where.NOT = { source: { startsWith: 'telegram', mode: 'insensitive' } }
    }

    const total = await prisma.transcript.count({ where })
    const totalPages = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE))
    const page = Math.min(requestedPage, totalPages)

    const items = await prisma.transcript.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * HISTORY_PAGE_SIZE,
      take: HISTORY_PAGE_SIZE,
      select: {
        id: true,
        source: true,
        filename: true,
        duration: true,
        wordCount: true,
        language: true,
        ...(schema.jobs ? { job: { select: { id: true } } } : {}),
        createdAt: true
      }
    })

    // Fetch distinct languages used by this user for the filter dropdown
    const distinctLanguages = await prisma.transcript.findMany({
      where: { userId: session.user.id, language: { not: null } },
      distinct: ['language'],
      select: { language: true }
    }).then(list => list.map(l => l.language).filter(Boolean))

    return NextResponse.json(
      { items, page, pageSize: HISTORY_PAGE_SIZE, total, totalPages, languages: distinctLanguages },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error) {
    console.error('Error fetching history:', error)
    return NextResponse.json({ error: 'Failed to fetch history' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized access' }, { status: 401 })
    }

    const { text, segments, source, filename, duration, wordCount, language, cacheId, expectedUserId } = await req.json()
    if (expectedUserId && expectedUserId !== session.user.id) {
      return NextResponse.json({ error: 'The signed-in account changed.' }, { status: 403 })
    }

    if (typeof text !== 'string' || !text || !source || (segments !== undefined && !Array.isArray(segments))) {
      return NextResponse.json({ error: 'Text and source are required' }, { status: 400 })
    }

    const cleanText = getPlainTranscriptText(text)
    const storedText = serializeTranscriptForStorage(text, segments)
    const computedWordCount = wordCount || countTranscriptWords(cleanText)
    const computedDuration = (typeof duration === 'number' && Number.isFinite(duration) && duration > 0)
      ? duration
      : Math.max(1, Math.round(computedWordCount / 2.3))

    // DEDUPLICATION: Check if identical transcript is already saved in history for this user
    const effectiveFilename = filename || (source && source !== 'file' && source !== 'LIVE VOICE' && source !== 'voice_record' ? source : undefined)

    const existing = await prisma.transcript.findFirst({
      where: {
        userId: session.user.id,
        text: { in: [cleanText, storedText] },
        ...(effectiveFilename
          ? { OR: [{ filename: effectiveFilename }, { filename: null, source: effectiveFilename }] }
          : { filename: null, source })
      },
      select: {
        id: true,
        text: true,
        source: true,
        filename: true,
        duration: true,
        wordCount: true,
        language: true,
        createdAt: true
      }
    })

    if (existing) {
      return NextResponse.json(existing, { status: 200 })
    }

    const schema = await getDatabaseCapabilities()
    const cache = schema.scopedCache && typeof cacheId === 'string'
      ? await prisma.transcriptCache.findFirst({ where: { id: cacheId, userId: session.user.id }, select: { id: true } })
      : null

    const transcript = await prisma.transcript.create({
      data: {
        text: storedText,
        source,
        filename: effectiveFilename || filename,
        duration: computedDuration,
        wordCount: computedWordCount,
        language,
        userId: session.user.id,
        ...(schema.scopedCache ? { cacheId: cache?.id } : {})
      },
      select: transcriptFields
    })

    return NextResponse.json(transcript, { status: 201 })
  } catch (error) {
    console.error('Error saving transcript:', error)
    return NextResponse.json({ error: 'Failed to save transcript' }, { status: 500 })
  }
}

export async function DELETE(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized access' }, { status: 401 })
    }

    const id = new URL(req.url).searchParams.get('id')
    if (!id) {
      return NextResponse.json({ error: 'ID is required' }, { status: 400 })
    }

    const userId = session.user.id
    const schema = await getDatabaseCapabilities()
    const deleted = await prisma.$transaction(async (transaction) => {
      const transcript = await transaction.transcript.findFirst({
        where: { id, userId },
        select: { id: true, ...(schema.scopedCache ? { cacheId: true } : {}) }
      })
      if (!transcript) return false
      const result = await transaction.transcript.deleteMany({ where: { id, userId } })
      if (!result.count) return false
      if (transcript.cacheId) {
        await transaction.transcriptCache.deleteMany({ where: { id: transcript.cacheId, userId } })
      }
      return true
    })

    if (!deleted) {
      return NextResponse.json({ error: 'Not found or unauthorized' }, { status: 404 })
    }
    return NextResponse.json({ success: true }, { status: 200 })
  } catch (error) {
    console.error('Error deleting transcript:', error)
    return NextResponse.json({ error: 'Failed to delete transcript' }, { status: 500 })
  }
}

export async function PATCH(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized access' }, { status: 401 })
    }

    const { id, text, segments, filename } = await req.json()
    const hasTextUpdate = typeof text === 'string'
    const hasFilenameUpdate = typeof filename === 'string' && filename.trim().length > 0

    if (!id || (!hasTextUpdate && !hasFilenameUpdate) || (segments !== undefined && !Array.isArray(segments))) {
      return NextResponse.json({ error: 'ID and text or filename are required' }, { status: 400 })
    }

    const updateData: Record<string, unknown> = {}
    let cleanText: string | undefined
    let wordCount: number | undefined

    if (hasTextUpdate) {
      cleanText = getPlainTranscriptText(text)
      wordCount = countTranscriptWords(cleanText)
      updateData.text = serializeTranscriptForStorage(text, segments)
      updateData.wordCount = wordCount
    }

    if (hasFilenameUpdate) {
      updateData.filename = filename.trim().slice(0, 180)
    }

    const updated = await prisma.transcript.updateMany({
      where: { id, userId: session.user.id },
      data: updateData
    })

    if (updated.count === 0) {
      return NextResponse.json({ error: 'Transcript not found or unauthorized' }, { status: 404 })
    }

    return NextResponse.json(
      {
        success: true,
        ...(cleanText !== undefined ? { text: cleanText, wordCount } : {}),
        ...(hasFilenameUpdate ? { filename: updateData.filename } : {})
      },
      { status: 200 }
    )
  } catch (error) {
    console.error('Error updating transcript:', error)
    return NextResponse.json({ error: 'Failed to update transcript' }, { status: 500 })
  }
}

