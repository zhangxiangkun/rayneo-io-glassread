import { compress, files } from 'rapp'
import { openRappFileSource, rappInflateRaw, readRappFileBytes } from './rappFileSource'
import { ZipArchiveReader } from './zipReader'

export interface GlassReadPartMeta {
  readonly v: number
  readonly bookId: string
  readonly title: string
  readonly part: number
  readonly total: number
  readonly totalRawBytes: number
  readonly totalGzBytes: number
}

export type IngestPartResult =
  | { readonly kind: 'not_pack' }
  | {
      readonly kind: 'partial'
      readonly bookId: string
      readonly title: string
      readonly receivedCount: number
      readonly totalParts: number
    }
  | {
      readonly kind: 'complete'
      readonly bookId: string
      readonly title: string
      readonly filePath: string
      readonly sizeBytes: number
    }

const WRITE_CHUNK = 64 * 1024

async function writeBytesChunked(targetPath: string, data: Uint8Array): Promise<void> {
  const fh = await files.promises.open(targetPath, 'w')
  try {
    let offset = 0
    while (offset < data.byteLength) {
      const end = Math.min(data.byteLength, offset + WRITE_CHUNK)
      const slice = data.subarray(offset, end)
      await fh.write(slice, 0, slice.byteLength, offset)
      offset = end
    }
  } finally {
    await fh.close()
  }
}

async function inspectPartZip(
  filePath: string,
): Promise<{ meta: GlassReadPartMeta; payload: Uint8Array } | null> {
  const source = await openRappFileSource(filePath)
  try {
    const zip = await ZipArchiveReader.open(source, rappInflateRaw)
    const metaEntry = zip.getEntry('glassread_part.json')
    const payloadEntry = zip.getEntry('payload.bin')
    if (!metaEntry || !payloadEntry) {
      return null
    }

    const metaText = await zip.readEntryText('glassread_part.json')
    const parsed = JSON.parse(metaText) as Record<string, unknown>
    const bookId = typeof parsed.bookId === 'string' ? parsed.bookId.replace(/[^a-zA-Z0-9_-]/g, '') : ''
    const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : '未命名书籍'
    const part = typeof parsed.part === 'number' ? Math.floor(parsed.part) : 0
    const total = typeof parsed.total === 'number' ? Math.floor(parsed.total) : 0
    if (!bookId || part < 1 || total < 1 || part > total) {
      return null
    }

    const payload = await zip.readEntryBytes('payload.bin')
    return {
      meta: {
        v: typeof parsed.v === 'number' ? parsed.v : 1,
        bookId,
        title,
        part,
        total,
        totalRawBytes: typeof parsed.totalRawBytes === 'number' ? parsed.totalRawBytes : 0,
        totalGzBytes: typeof parsed.totalGzBytes === 'number' ? parsed.totalGzBytes : payload.byteLength,
      },
      payload,
    }
  } catch {
    return null
  } finally {
    await source.close()
  }
}

async function gunzipAndSaveBook(title: string, bookId: string, gzBytes: Uint8Array): Promise<IngestPartResult> {
  const inflated = await compress.decode(gzBytes, {
    format: 'gzip',
    maxOutputBytes: 32 * 1024 * 1024,
  })
  const plainBytes = inflated instanceof Uint8Array ? inflated : new Uint8Array(inflated)

  await files.promises.mkdir('books', { recursive: true })
  const targetPath = `books/pack_${Date.now()}_${bookId.slice(0, 6)}.txt`
  await writeBytesChunked(targetPath, plainBytes)

  return {
    kind: 'complete',
    bookId,
    title,
    filePath: targetPath,
    sizeBytes: plainBytes.byteLength,
  }
}

interface StagingRecord {
  readonly title: string
  readonly total: number
  readonly parts: number[]
}

/**
 * Inspect an imported .zip file. If it is a GlassRead compressed part created by
 * `tools/pack_book.py`, stage it and automatically stitch + gunzip the complete
 * book once all parts 1..total have been imported.
 */
export async function tryIngestGlassReadPart(importedZipPath: string): Promise<IngestPartResult> {
  const inspected = await inspectPartZip(importedZipPath)
  if (!inspected) {
    return { kind: 'not_pack' }
  }

  const { meta, payload } = inspected

  // Clean up the temporary imported .zip copy once extracted
  try {
    await files.promises.unlink(importedZipPath)
  } catch {
    // Ignore cleanup error
  }

  // Fast path: entire compressed book fits in a single <=115 KiB .zip!
  if (meta.total === 1) {
    return gunzipAndSaveBook(meta.title, meta.bookId, payload)
  }

  const stageDir = `books/staging/${meta.bookId}`
  const metaPath = `${stageDir}/meta.json`
  const partPath = `${stageDir}/part_${meta.part}.bin`

  await files.promises.mkdir(stageDir, { recursive: true })
  await writeBytesChunked(partPath, payload)

  let existingParts = new Set<number>()
  try {
    const rawMeta = await files.promises.readFile(metaPath, 'utf8')
    const parsed = JSON.parse(typeof rawMeta === 'string' ? rawMeta : String(rawMeta)) as Partial<StagingRecord>
    if (Array.isArray(parsed.parts)) {
      for (const p of parsed.parts) {
        if (typeof p === 'number' && p >= 1 && p <= meta.total) {
          existingParts.add(p)
        }
      }
    }
  } catch {
    // First part for this bookId
  }

  existingParts.add(meta.part)
  const sortedParts = Array.from(existingParts).sort((a, b) => a - b)

  const record: StagingRecord = {
    title: meta.title,
    total: meta.total,
    parts: sortedParts,
  }
  await files.promises.writeFile(metaPath, JSON.stringify(record), 'utf8')

  if (sortedParts.length < meta.total) {
    return {
      kind: 'partial',
      bookId: meta.bookId,
      title: meta.title,
      receivedCount: sortedParts.length,
      totalParts: meta.total,
    }
  }

  // All parts 1..total are present — assemble gzip stream in order
  const chunks: Uint8Array[] = []
  let totalGzLen = 0
  for (let p = 1; p <= meta.total; p++) {
    const chunkBytes = await readRappFileBytes(`${stageDir}/part_${p}.bin`, 256 * 1024)
    chunks.push(chunkBytes)
    totalGzLen += chunkBytes.byteLength
  }

  const combined = new Uint8Array(totalGzLen)
  let offset = 0
  for (const c of chunks) {
    combined.set(c, offset)
    offset += c.byteLength
  }

  const result = await gunzipAndSaveBook(meta.title, meta.bookId, combined)

  // Clean up staging directory after book is safely written
  try {
    await files.promises.rm(stageDir, { recursive: true, force: true })
  } catch {
    // Ignore cleanup error
  }

  return result
}
