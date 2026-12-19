export const MAX_MEDIA_UPLOAD_MB = 2000
export const MAX_MEDIA_UPLOAD_BYTES = MAX_MEDIA_UPLOAD_MB * 1024 * 1024

export function formatUploadLimit(mb: number = MAX_MEDIA_UPLOAD_MB): string {
  if (mb >= 1000 && mb % 1000 === 0) {
    return `${mb / 1000} GB`
  }
  if (mb >= 1024 && mb % 1024 === 0) {
    return `${mb / 1024} GB`
  }
  return `${mb.toLocaleString()} MB`
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const gb = 1024 * 1024 * 1024
  const mb = 1024 * 1024
  if (bytes >= gb) return `${(bytes / gb).toFixed(2)} GB`
  if (bytes >= mb) return `${(bytes / mb).toFixed(2)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

// Safe cap for server-side in-memory buffering (e.g. YouTube downloads or self-hosted Telegram Bot API on serverless).
export const MAX_SERVER_BUFFER_BYTES = 200 * 1024 * 1024

// Reserve space for multipart boundaries and metadata under Vercel's 4.5 MB cap.
export const MAX_INLINE_UPLOAD_BYTES = 4_000_000
