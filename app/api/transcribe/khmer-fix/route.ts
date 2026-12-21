import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions, isUserAdmin } from '@/lib/auth'
import { getConfiguredKeys, GEMINI_UNAVAILABLE } from '@/lib/geminiConfig'
import { getOptimalKeyOrder, getOptimalModelOrder } from '@/lib/fleet'
import { proofreadKhmerOrthography, verifyKhmerSegmentsWithAudio, verifyKhmerTranscriptWithAudio } from '@/lib/gemini'
import { cleanKhmerText, hasKhmerScript, normalizeTranscriptSegments, type TranscriptSegment } from '@/lib/transcript'
import { getKhmerPreferences, mergeKhmerReplacements, mergeKhmerVocabulary, resolveKhmerPrefsScope } from '@/lib/khmerPreferences'
import { getOperationsSettings } from '@/lib/operations'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 120

const MAX_VERIFY_AUDIO_BYTES = 10 * 1024 * 1024 // 10 MB inline limit

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Please sign in to fix Khmer transcripts.' }, { status: 401 })
  }

  const keys = getConfiguredKeys()
  if (!keys.length) {
    return NextResponse.json({ error: GEMINI_UNAVAILABLE }, { status: 503 })
  }

  if ((await getOperationsSettings()).safeMode) {
    return NextResponse.json({ error: 'AI processing is temporarily paused by Safe Mode.' }, { status: 503 })
  }

  const isAdmin = isUserAdmin(session.user.email, session.user.role)
  const savedPrefs = await getKhmerPreferences(resolveKhmerPrefsScope({ userId: session.user.id, isAdmin }))

  let text = ''
  let segments: TranscriptSegment[] = []
  let audioBuffer: Buffer | null = null
  let audioMimeType = 'audio/mpeg'
  let extraVocab: string[] = []
  let extraReplacements = savedPrefs.replacements

  const contentType = req.headers.get('content-type') || ''
  if (contentType.includes('multipart/form-data')) {
    const formData = await req.formData()
    text = String(formData.get('text') || '').trim()
    const segRaw = formData.get('segments')
    if (typeof segRaw === 'string' && segRaw.trim()) {
      try {
        segments = normalizeTranscriptSegments(JSON.parse(segRaw))
      } catch {
        segments = []
      }
    }
    const vocabRaw = formData.get('customVocabulary')
    if (typeof vocabRaw === 'string' && vocabRaw.trim()) {
      try {
        extraVocab = JSON.parse(vocabRaw)
      } catch {}
    }
    const repRaw = formData.get('replacements')
    if (typeof repRaw === 'string' && repRaw.trim()) {
      try {
        extraReplacements = mergeKhmerReplacements(savedPrefs.replacements, JSON.parse(repRaw))
      } catch {}
    }
    const fileVal = formData.get('file')
    if (fileVal instanceof File && fileVal.size > 0 && fileVal.size <= MAX_VERIFY_AUDIO_BYTES) {
      audioBuffer = Buffer.from(await fileVal.arrayBuffer())
      audioMimeType = fileVal.type || 'audio/mpeg'
    }
  } else {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request payload.' }, { status: 400 })
    }
    text = String(body.text || '').trim()
    if (Array.isArray(body.segments)) {
      segments = normalizeTranscriptSegments(body.segments)
    }
    if (Array.isArray(body.customVocabulary)) {
      extraVocab = body.customVocabulary
    }
    if (Array.isArray(body.replacements)) {
      extraReplacements = mergeKhmerReplacements(savedPrefs.replacements, body.replacements)
    }
  }

  if (!text) {
    return NextResponse.json({ error: 'Transcript text is empty.' }, { status: 400 })
  }

  const customVocabulary = mergeKhmerVocabulary(savedPrefs.customVocabulary, extraVocab)
  const orderedKeys = getOptimalKeyOrder(undefined, keys)
  const primaryKey = orderedKeys[0]?.key || keys[0]
  const accuracyModels = getOptimalModelOrder(undefined, { preferAccuracy: true })
  const primaryModel = accuracyModels[0] || 'gemini-2.5-flash'

  // Deterministic pass first (safe Unicode + saved replacement rules)
  const baseSegments = segments.map((seg) => {
    const cleaned = cleanKhmerText(seg.text, extraReplacements)
    return { ...seg, text: cleaned, words: cleaned === seg.text ? seg.words : undefined }
  })
  const baseText = baseSegments.length
    ? baseSegments.map((s) => s.text).join('\n\n')
    : cleanKhmerText(text, extraReplacements)

  if (!hasKhmerScript(baseText)) {
    return NextResponse.json({
      text: baseText,
      segments: baseSegments,
      mode: 'orthography-cleaned',
      changed: baseText !== text
    })
  }

  try {
    if (audioBuffer) {
      if (baseSegments.length > 0) {
        const verified = await verifyKhmerSegmentsWithAudio(primaryKey, {
          segments: baseSegments,
          text: baseText,
          mimeType: audioMimeType,
          inlineData: audioBuffer,
          modelName: primaryModel,
          customVocabulary,
          replacements: extraReplacements,
          timeoutMs: 40_000
        })
        if (verified) {
          return NextResponse.json({
            text: verified.text,
            segments: verified.segments,
            mode: 'audio-verified',
            changed: verified.text !== text
          })
        }
      } else {
        const verifiedText = await verifyKhmerTranscriptWithAudio(primaryKey, {
          draftText: baseText,
          mimeType: audioMimeType,
          inlineBase64: audioBuffer.toString('base64'),
          models: accuracyModels.slice(0, 2),
          customVocabulary,
          replacements: extraReplacements,
          timeoutMs: 40_000
        })
        if (verifiedText) {
          return NextResponse.json({
            text: verifiedText,
            segments: [],
            mode: 'audio-verified',
            changed: verifiedText !== text
          })
        }
      }
    }

    const proofread = await proofreadKhmerOrthography(primaryKey, {
      segments: baseSegments,
      text: baseText,
      customVocabulary,
      replacements: extraReplacements,
      timeoutMs: 25_000
    })

    return NextResponse.json({
      text: proofread.text,
      segments: proofread.segments,
      mode: 'orthography-cleaned',
      changed: proofread.text !== text
    })
  } catch (err) {
    console.error('[API /transcribe/khmer-fix] Error:', err)
    return NextResponse.json({
      text: baseText,
      segments: baseSegments,
      mode: 'orthography-cleaned',
      changed: baseText !== text
    })
  }
}
