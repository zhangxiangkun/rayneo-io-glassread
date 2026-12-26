import { compress, files } from 'rapp'
import {
  openDocxFromSource,
  openEpubFromSource,
  openFlatBytesEbook,
  openZipTextCollectionFromSource,
  type EbookFormat,
  type LoadedEbook,
} from './ebookParser'
import { type RandomAccessSource } from './zipReader'

const CHUNK_SIZE = 64 * 1024

/**
 * Chunked random-access file reader backed by RayNeo SDK files.promises.open().
 * Reads in 64 KiB slices to stay comfortably within per-call bridge buffer limits
 * even for multi-megabyte EPUB/DOCX/ZIP archives.
 */
export async function openRappFileSource(filePath: string): Promise<RandomAccessSource> {
  const info = await files.promises.stat(filePath)
  const size = Number(info.size)
  const handle = await files.promises.open(filePath, 'r')
  let closed = false

  return {
    size,
    async readAt(offset: number, length: number): Promise<Uint8Array> {
      if (closed) {
        throw new Error('文件句柄已关闭')
      }
      const clampedOffset = Math.max(0, Math.min(size, offset))
      const targetLen = Math.max(0, Math.min(length, size - clampedOffset))
      const out = new Uint8Array(targetLen)
      let filled = 0
      while (filled < targetLen) {
        const toRead = Math.min(CHUNK_SIZE, targetLen - filled)
        const slice = new Uint8Array(toRead)
        const { bytesRead } = await handle.read(slice, 0, toRead, clampedOffset + filled)
        if (bytesRead <= 0) break
        out.set(slice.subarray(0, bytesRead), filled)
        filled += bytesRead
      }
      return filled === targetLen ? out : out.subarray(0, filled)
    },
    async close(): Promise<void> {
      if (!closed) {
        closed = true
        await handle.close()
      }
    },
  }
}

export async function readRappFileBytes(filePath: string, maxBytes = 32 * 1024 * 1024): Promise<Uint8Array> {
  const info = await files.promises.stat(filePath)
  const size = Number(info.size)
  if (size <= CHUNK_SIZE) {
    const raw = await files.promises.readFile(filePath)
    if (raw instanceof Uint8Array) {
      return raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
        ? raw
        : raw.slice()
    }
    return new Uint8Array(raw)
  }
  const source = await openRappFileSource(filePath)
  try {
    const readLen = Math.min(source.size, maxBytes)
    return await source.readAt(0, readLen)
  } finally {
    await source.close()
  }
}

export async function rappInflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  const inflated = await compress.decode(compressed, {
    format: 'raw',
    maxOutputBytes: 16 * 1024 * 1024,
  })
  return inflated instanceof Uint8Array ? inflated : new Uint8Array(inflated)
}

export async function openLocalEbook(
  filePath: string,
  format: EbookFormat,
  fallbackTitle: string,
): Promise<LoadedEbook> {
  if (format === 'epub') {
    const source = await openRappFileSource(filePath)
    return openEpubFromSource(source, rappInflateRaw, fallbackTitle)
  }
  if (format === 'docx') {
    const source = await openRappFileSource(filePath)
    return openDocxFromSource(source, rappInflateRaw, fallbackTitle)
  }
  if (format === 'zip') {
    const source = await openRappFileSource(filePath)
    return openZipTextCollectionFromSource(source, rappInflateRaw, fallbackTitle)
  }
  const bytes = await readRappFileBytes(filePath)
  return openFlatBytesEbook(bytes, format, fallbackTitle)
}
