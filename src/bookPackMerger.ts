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
  readonly partCrc32?: number
  readonly fullCrc32?: number
}

export type IngestPartResult =
  | { readonly kind: 'not_pack' }
  | {
      readonly kind: 'partial'
      readonly bookId: string
      readonly title: string
      readonly receivedParts: readonly number[]
      readonly missingParts: readonly number[]
      readonly totalParts: number
    }
  | {
      readonly kind: 'complete'
      readonly bookId: string
      readonly title: string
      readonly filePath: string
      readonly sizeBytes: number
    }

// Use 32 KiB copies with byteOffset === 0 so native bridge writes never misread subarray offsets.
const WRITE_CHUNK = 32 * 1024

async function writeBytesChunked(targetPath: string, data: Uint8Array): Promise<void> {
  const fh = await files.promises.open(targetPath, 'w')
  try {
    let offset = 0
    while (offset < data.byteLength) {
      const end = Math.min(data.byteLength, offset + WRITE_CHUNK)
      // Always allocate an isolated Uint8Array copy (byteOffset === 0) for bridge safety.
      const slice = data.slice(offset, end)
      let writtenInSlice = 0
      while (writtenInSlice < slice.byteLength) {
        const sub = writtenInSlice === 0 ? slice : slice.slice(writtenInSlice)
        const { bytesWritten } = await fh.write(sub, 0, sub.byteLength, offset + writtenInSlice)
        if (bytesWritten <= 0) {
          throw new Error(`写入文件失败（已写 ${offset + writtenInSlice}/${data.byteLength} 字节）`)
        }
        writtenInSlice += bytesWritten
      }
      offset = end
    }
  } finally {
    await fh.close()
  }
}

function toUnsignedCrc(value: number): number {
  return value >>> 0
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
      throw new Error('分片元数据无效，请重新运行 pack_book.py 生成')
    }

    const payload = await zip.readEntryBytes('payload.bin')
    const partCrc32 = typeof parsed.partCrc32 === 'number' ? toUnsignedCrc(parsed.partCrc32) : undefined
    if (partCrc32 !== undefined) {
      const actualCrc = toUnsignedCrc(compress.crc32(payload))
      if (actualCrc !== partCrc32) {
        throw new Error(`第 ${part} 片校验失败，请重新导入该分片`)
      }
    }

    return {
      meta: {
        v: typeof parsed.v === 'number' ? parsed.v : 1,
        bookId,
        title,
        part,
        total,
        totalRawBytes: typeof parsed.totalRawBytes === 'number' ? parsed.totalRawBytes : 0,
        totalGzBytes: typeof parsed.totalGzBytes === 'number' ? parsed.totalGzBytes : payload.byteLength,
        partCrc32,
        fullCrc32: typeof parsed.fullCrc32 === 'number' ? toUnsignedCrc(parsed.fullCrc32) : undefined,
      },
      payload,
    }
  } finally {
    await source.close()
  }
}

async function gunzipAndSaveBook(meta: GlassReadPartMeta, gzBytes: Uint8Array): Promise<IngestPartResult> {
  const inflated = await compress.decode(gzBytes, {
    format: 'gzip',
    maxOutputBytes: 32 * 1024 * 1024,
  })
  const plainBytes = inflated instanceof Uint8Array ? inflated.slice() : new Uint8Array(inflated)

  if (meta.totalRawBytes > 0 && plainBytes.byteLength !== meta.totalRawBytes) {
    throw new Error(
      `合并校验失败：解压长度 ${plainBytes.byteLength} 与预期 ${meta.totalRawBytes} 不符，请重新导入分片`,
    )
  }
  if (meta.fullCrc32 !== undefined) {
    const actualFullCrc = toUnsignedCrc(compress.crc32(plainBytes))
    if (actualFullCrc !== meta.fullCrc32) {
      throw new Error('合并后的整书校验和不匹配，请重新导入分片')
    }
  }

  await files.promises.mkdir('books', { recursive: true })
  const targetPath = `books/pack_${Date.now()}_${meta.bookId.slice(0, 6)}.txt`
  await writeBytesChunked(targetPath, plainBytes)

  // Verify saved file byte length matches expected uncompressed book size
  const stat = await files.promises.stat(targetPath)
  if (Number(stat.size) !== plainBytes.byteLength) {
    throw new Error(`落盘校验失败（写入 ${stat.size}/${plainBytes.byteLength} 字节）`)
  }

  return {
    kind: 'complete',
    bookId: meta.bookId,
    title: meta.title,
    filePath: targetPath,
    sizeBytes: plainBytes.byteLength,
  }
}

interface StagingRecord {
  readonly title: string
  readonly total: number
  readonly parts: number[]
  readonly partCrcs?: Record<string, number>
}

/**
 * Inspect an imported .zip file. If it is a GlassRead compressed part created by
 * `tools/pack_book.py`, stage it and automatically stitch + gunzip the complete
 * book once all parts 1..total have been imported (in any order).
 */
export async function tryIngestGlassReadPart(importedZipPath: string): Promise<IngestPartResult> {
  let inspected: { meta: GlassReadPartMeta; payload: Uint8Array } | null
  try {
    inspected = await inspectPartZip(importedZipPath)
  } catch (err) {
    // Only treat as regular zip if it lacks glassread_part.json; rethrow real pack corruption errors.
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('分片') || msg.includes('校验')) {
      throw err
    }
    return { kind: 'not_pack' }
  }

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
    return gunzipAndSaveBook(meta, payload)
  }

  const stageDir = `books/staging/${meta.bookId}`
  const metaPath = `${stageDir}/meta.json`
  const partPath = `${stageDir}/part_${meta.part}.bin`

  await files.promises.mkdir(stageDir, { recursive: true })
  await writeBytesChunked(partPath, payload)

  // Read back and verify the staged part immediately to guarantee zero write corruption
  const verifyBytes = await readRappFileBytes(partPath, 256 * 1024)
  if (verifyBytes.byteLength !== payload.byteLength) {
    throw new Error(`暂存第 ${meta.part} 片长度异常，请重试`)
  }
  const stagedCrc = toUnsignedCrc(compress.crc32(verifyBytes))
  if (meta.partCrc32 !== undefined && stagedCrc !== meta.partCrc32) {
    throw new Error(`暂存第 ${meta.part} 片内容校验异常，请重试`)
  }

  const existingParts = new Set<number>()
  const partCrcs: Record<string, number> = {}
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
    if (parsed.partCrcs && typeof parsed.partCrcs === 'object') {
      for (const [k, v] of Object.entries(parsed.partCrcs)) {
        if (typeof v === 'number') partCrcs[k] = toUnsignedCrc(v)
      }
    }
  } catch {
    // First part for this bookId
  }

  existingParts.add(meta.part)
  partCrcs[String(meta.part)] = stagedCrc
  const sortedParts = Array.from(existingParts).sort((a, b) => a - b)

  const record: StagingRecord = {
    title: meta.title,
    total: meta.total,
    parts: sortedParts,
    partCrcs,
  }
  await files.promises.writeFile(metaPath, JSON.stringify(record), 'utf8')

  if (sortedParts.length < meta.total) {
    const missingParts: number[] = []
    for (let p = 1; p <= meta.total; p++) {
      if (!existingParts.has(p)) missingParts.push(p)
    }
    return {
      kind: 'partial',
      bookId: meta.bookId,
      title: meta.title,
      receivedParts: sortedParts,
      missingParts,
      totalParts: meta.total,
    }
  }

  // All parts 1..total are present — assemble gzip stream strictly in 1..total order
  const chunks: Uint8Array[] = []
  let totalGzLen = 0
  for (let p = 1; p <= meta.total; p++) {
    const chunkBytes = await readRappFileBytes(`${stageDir}/part_${p}.bin`, 256 * 1024)
    const expectedCrc = partCrcs[String(p)]
    if (expectedCrc !== undefined && toUnsignedCrc(compress.crc32(chunkBytes)) !== expectedCrc) {
      throw new Error(`第 ${p} 片暂存数据损坏，请重新导入第 ${p} 片`)
    }
    chunks.push(chunkBytes)
    totalGzLen += chunkBytes.byteLength
  }

  if (meta.totalGzBytes > 0 && totalGzLen !== meta.totalGzBytes) {
    throw new Error(`分片总长度 ${totalGzLen} 与预期 ${meta.totalGzBytes} 不符，请重新打包并导入`)
  }

  const combined = new Uint8Array(totalGzLen)
  let offset = 0
  for (const c of chunks) {
    combined.set(c, offset)
    offset += c.byteLength
  }

  const result = await gunzipAndSaveBook(meta, combined)

  // Clean up staging directory after book is safely written
  try {
    await files.promises.rm(stageDir, { recursive: true, force: true })
  } catch {
    // Ignore cleanup error
  }

  return result
}
