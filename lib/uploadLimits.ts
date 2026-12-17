export const MAX_MEDIA_UPLOAD_MB = 2000
export const MAX_MEDIA_UPLOAD_BYTES = MAX_MEDIA_UPLOAD_MB * 1024 * 1024

// Safe cap for server-side in-memory buffering (e.g. YouTube downloads or self-hosted Telegram Bot API on serverless).
export const MAX_SERVER_BUFFER_BYTES = 200 * 1024 * 1024

// Reserve space for multipart boundaries and metadata under Vercel's 4.5 MB cap.
export const MAX_INLINE_UPLOAD_BYTES = 4_000_000
