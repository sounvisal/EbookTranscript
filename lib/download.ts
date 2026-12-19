import {
  buildDisplaySegments,
  formatSrtTimestamp,
  formatTimestamp,
  formatVttTimestamp,
  type TranscriptSegment
} from './transcript'

export function downloadFile(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

export function formatTimestampedText(text: string, segments?: TranscriptSegment[]) {
  const timedSegments = buildDisplaySegments(text, segments)
  if (!timedSegments.length) return text
  return timedSegments
    .map((segment) => `[${formatTimestamp(segment.start)}] ${segment.text}`)
    .join('\n\n')
}

export function downloadTxt(text: string, source: string = 'transcript') {
  downloadFile(text, `${source}.txt`, 'text/plain;charset=utf-8')
}

export function downloadTimestampedTxt(text: string, source: string = 'transcript', segments?: TranscriptSegment[]) {
  downloadFile(formatTimestampedText(text, segments), `${source}-timestamps.txt`, 'text/plain;charset=utf-8')
}

export function downloadMarkdown(text: string, source: string = 'transcript', segments?: TranscriptSegment[]) {
  const cleanTitle = source.replace(/\.[^./\\]+$/, '') || 'Transcript'
  const timedSegments = buildDisplaySegments(text, segments)
  const body = timedSegments.length > 0
    ? timedSegments.map((segment) => `**[${formatTimestamp(segment.start)}]** ${segment.text}`).join('\n\n')
    : text
  const markdown = `# ${cleanTitle}\n\n${body}\n`
  downloadFile(markdown, `${cleanTitle}.md`, 'text/markdown;charset=utf-8')
}

export function downloadSrt(text: string, source: string = 'transcript', segments?: TranscriptSegment[]) {
  const timedSegments = buildDisplaySegments(text, segments)
  const srt = timedSegments
    .map((segment, index) => [
      String(index + 1),
      `${formatSrtTimestamp(segment.start)} --> ${formatSrtTimestamp(segment.end || segment.start + 3)}`,
      segment.text
    ].join('\n'))
    .join('\n\n')

  downloadFile(srt, `${source}.srt`, 'text/plain;charset=utf-8')
}

export function downloadVtt(text: string, source: string = 'transcript', segments?: TranscriptSegment[]) {
  const timedSegments = buildDisplaySegments(text, segments)
  const vtt = `WEBVTT\n\n${timedSegments
    .map((segment) => [
      `${formatVttTimestamp(segment.start)} --> ${formatVttTimestamp(segment.end || segment.start + 3)}`,
      segment.text
    ].join('\n'))
    .join('\n\n')}`

  downloadFile(vtt, `${source}.vtt`, 'text/vtt;charset=utf-8')
}

export function downloadJson(text: string, source: string = 'transcript', segments?: TranscriptSegment[]) {
  const timedSegments = buildDisplaySegments(text, segments)
  const cleanTitle = source.replace(/\.[^./\\]+$/, '') || 'transcript'
  const payload = JSON.stringify(
    {
      source,
      text,
      segments: timedSegments
    },
    null,
    2
  )
  downloadFile(payload, `${cleanTitle}.json`, 'application/json;charset=utf-8')
}
