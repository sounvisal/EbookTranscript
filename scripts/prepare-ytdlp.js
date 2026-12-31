const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { pipeline } = require('node:stream/promises')

const YTDLP_VERSION = '2026.12.12'
const YTDLP_SHA256 = {
  'yt-dlp.exe': '4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6',
  'yt-dlp_linux': '57fb976d662123be366065e364f0f4a8924007c2988c7b1ca3b309201333cc7a'
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

function isStandaloneLinuxElf(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r')
    try {
      const magic = Buffer.alloc(4)
      const bytesRead = fs.readSync(fd, magic, 0, 4, 0)
      return bytesRead === 4 && magic[0] === 0x7f && magic[1] === 0x45 && magic[2] === 0x4c && magic[3] === 0x46
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return false
  }
}

async function prepare() {
  const isWin = process.platform === 'win32'
  const binaryName = isWin ? 'yt-dlp.exe' : 'yt-dlp'
  const assetName = isWin ? 'yt-dlp.exe' : 'yt-dlp_linux'
  const expectedSha256 = YTDLP_SHA256[assetName]
  const binDir = path.join(process.cwd(), 'node_modules', 'youtube-dl-exec', 'bin')
  const targetBinary = path.join(binDir, binaryName)

  if (fs.existsSync(targetBinary)) {
    if (isWin || isStandaloneLinuxElf(targetBinary)) {
      console.log(`[prepare-ytdlp] Standalone binary already exists at ${targetBinary}`)
      if (!isWin) {
        try {
          fs.chmodSync(targetBinary, 0o755)
        } catch {}
      }
      return
    }
    console.log(`[prepare-ytdlp] Existing Linux ${targetBinary} is a Python script (not ELF); replacing with standalone yt-dlp_linux...`)
  }

  const tempBinary = `${targetBinary}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.mkdirSync(binDir, { recursive: true })
    const downloadUrl = `https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/${assetName}`

    console.log(`[prepare-ytdlp] Downloading ${binaryName} (${YTDLP_VERSION}) from ${downloadUrl}...`)
    const res = await fetch(downloadUrl, { redirect: 'follow', signal: AbortSignal.timeout(60_000) })
    if (!res.ok || !res.body) {
      console.warn(`[prepare-ytdlp] Download failed with HTTP ${res.status}`)
      return
    }

    const fileStream = fs.createWriteStream(tempBinary, { mode: 0o600 })
    await pipeline(res.body, fileStream)

    const actualSha256 = await sha256File(tempBinary)
    if (actualSha256 !== expectedSha256) {
      fs.rmSync(tempBinary, { force: true })
      console.error(`[prepare-ytdlp] Checksum mismatch for ${assetName}: expected ${expectedSha256}, got ${actualSha256}`)
      return
    }

    if (!isWin) {
      fs.chmodSync(tempBinary, 0o755)
    }
    fs.renameSync(tempBinary, targetBinary)
    console.log(`[prepare-ytdlp] Verified and installed ${binaryName} (${YTDLP_VERSION}) at ${targetBinary}`)
  } catch (err) {
    try { fs.rmSync(tempBinary, { force: true }) } catch {}
    console.warn(`[prepare-ytdlp] Non-fatal error preparing yt-dlp:`, err.message || err)
  }
}

prepare()
