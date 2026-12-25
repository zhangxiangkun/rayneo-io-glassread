export interface RandomAccessSource {
  readonly size: number
  readAt(offset: number, length: number): Promise<Uint8Array>
  close(): Promise<void>
}

export type RawInflateFn = (compressed: Uint8Array) => Promise<Uint8Array>

export interface ZipEntryInfo {
  readonly name: string
  readonly compressionMethod: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly localHeaderOffset: number
}

const SIG_EOCD = 0x06054b50
const SIG_CD = 0x02014b50
const SIG_LOCAL = 0x04034b50

function readUint16LE(buf: Uint8Array, offset: number): number {
  return buf[offset] | (buf[offset + 1] << 8)
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] |
      (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) |
      (buf[offset + 3] << 24)) >>>
    0
  )
}

function normalizeZipPath(name: string): string {
  return name.replace(/\\/g, '/').replace(/^\/+/, '')
}

/**
 * Random-access ZIP archive reader designed for large EPUB and ZIP ebooks.
 * Reads only the central directory and inflates requested text entries on demand,
 * avoiding full-archive extraction and bypassing entry-count limits from images/fonts.
 */
export class ZipArchiveReader {
  private readonly source: RandomAccessSource
  private readonly inflateRaw: RawInflateFn
  private readonly entries = new Map<string, ZipEntryInfo>()
  private readonly entryList: ZipEntryInfo[] = []

  private constructor(source: RandomAccessSource, inflateRaw: RawInflateFn) {
    this.source = source
    this.inflateRaw = inflateRaw
  }

  static async open(source: RandomAccessSource, inflateRaw: RawInflateFn): Promise<ZipArchiveReader> {
    const reader = new ZipArchiveReader(source, inflateRaw)
    await reader.parseCentralDirectory()
    return reader
  }

  private async parseCentralDirectory(): Promise<void> {
    const fileSize = this.source.size
    if (fileSize < 22) {
      throw new Error('无效的 ZIP / EPUB 文件（文件过小）')
    }

    const tailLen = Math.min(fileSize, 65557)
    const tailOffset = fileSize - tailLen
    const tail = await this.source.readAt(tailOffset, tailLen)

    let eocdPos = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (readUint32LE(tail, i) === SIG_EOCD) {
        const commentLen = readUint16LE(tail, i + 20)
        if (i + 22 + commentLen <= tail.length) {
          eocdPos = i
          break
        }
      }
    }

    if (eocdPos < 0) {
      throw new Error('未找到 ZIP 目录索引，文件可能损坏或加密')
    }

    const cdSize = readUint32LE(tail, eocdPos + 12)
    const cdOffset = readUint32LE(tail, eocdPos + 16)
    if (cdOffset + cdSize > fileSize) {
      throw new Error('ZIP 目录索引越界（暂不支持 ZIP64 超大归档）')
    }

    const cdBuf = await this.source.readAt(cdOffset, cdSize)
    const decoder = new TextDecoder('utf-8')
    let pos = 0

    while (pos + 46 <= cdBuf.length) {
      if (readUint32LE(cdBuf, pos) !== SIG_CD) {
        break
      }
      const compressionMethod = readUint16LE(cdBuf, pos + 10)
      const compressedSize = readUint32LE(cdBuf, pos + 20)
      const uncompressedSize = readUint32LE(cdBuf, pos + 24)
      const nameLen = readUint16LE(cdBuf, pos + 28)
      const extraLen = readUint16LE(cdBuf, pos + 30)
      const commentLen = readUint16LE(cdBuf, pos + 32)
      const localHeaderOffset = readUint32LE(cdBuf, pos + 42)

      const nameBytes = cdBuf.subarray(pos + 46, pos + 46 + nameLen)
      const name = normalizeZipPath(decoder.decode(nameBytes))

      const info: ZipEntryInfo = {
        name,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      }
      this.entryList.push(info)
      this.entries.set(name, info)
      this.entries.set(name.toLowerCase(), info)

      pos += 46 + nameLen + extraLen + commentLen
    }
  }

  listEntries(): readonly ZipEntryInfo[] {
    return this.entryList
  }

  getEntry(path: string): ZipEntryInfo | undefined {
    const clean = normalizeZipPath(path)
    return this.entries.get(clean) ?? this.entries.get(clean.toLowerCase())
  }

  async readEntryBytes(path: string): Promise<Uint8Array> {
    const entry = this.getEntry(path)
    if (!entry) {
      throw new Error(`压缩包内缺少条目：${path}`)
    }

    const header = await this.source.readAt(entry.localHeaderOffset, 30)
    if (header.length < 30 || readUint32LE(header, 0) !== SIG_LOCAL) {
      throw new Error(`ZIP 条目头损坏：${entry.name}`)
    }
    const nameLen = readUint16LE(header, 26)
    const extraLen = readUint16LE(header, 28)
    const dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen
    const rawData = await this.source.readAt(dataOffset, entry.compressedSize)

    if (entry.compressionMethod === 0) {
      return rawData
    }
    if (entry.compressionMethod === 8) {
      return this.inflateRaw(rawData)
    }
    throw new Error(`不支持的 ZIP 压缩算法 (${entry.compressionMethod})：${entry.name}`)
  }

  async readEntryText(path: string): Promise<string> {
    const bytes = await this.readEntryBytes(path)
    const sliced =
      bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
        ? bytes.subarray(3)
        : bytes
    return new TextDecoder('utf-8').decode(sliced)
  }

  async close(): Promise<void> {
    await this.source.close()
  }
}
