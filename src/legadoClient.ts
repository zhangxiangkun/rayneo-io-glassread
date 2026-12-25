import { fetch, files, http } from 'rapp'
import { detectFormat, type EbookFormat } from './ebookParser'

export interface LegadoBook {
  readonly bookUrl: string
  readonly name: string
  readonly author: string
  readonly origin: string
  readonly durChapterIndex: number
  readonly durChapterPos: number
  readonly durChapterTitle: string
  readonly totalChapterNum: number
}

export interface LegadoChapter {
  readonly index: number
  readonly title: string
  readonly url: string
}

export interface LegadoProgressPayload {
  readonly name: string
  readonly author: string
  readonly durChapterIndex: number
  readonly durChapterPos: number
  readonly durChapterTime: number
  readonly durChapterTitle: string
}

interface LegadoEnvelope<T> {
  isSuccess?: boolean
  errorMsg?: string
  data?: T
}

function sanitizePort(portInput: string | number): number {
  const parsed = typeof portInput === 'number' ? portInput : parseInt(portInput.trim(), 10)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error('端口号无效（请输入 1-65535 之间的数字，如 1122）')
  }
  return parsed
}

async function legadoGetJson<T>(portInput: string | number, pathAndQuery: string): Promise<T> {
  const port = sanitizePort(portInput)
  const url = `http://127.0.0.1:${port}${pathAndQuery}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    const rawText = await response.text()
    const json = JSON.parse(rawText) as LegadoEnvelope<T>
    if (json && json.isSuccess === false) {
      throw new Error(json.errorMsg || '阅读 Web 服务返回错误')
    }
    if (json && json.data !== undefined) {
      return json.data
    }
    throw new Error('返回数据格式无法识别')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('ECONNREFUSED') || msg.includes('abort') || msg.includes('connect')) {
      throw new Error(`无法连接 127.0.0.1:${port}，请先在「阅读(Legado)」中打开 Web 服务`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchLegadoBookshelf(port: string | number): Promise<LegadoBook[]> {
  const rawList = await legadoGetJson<unknown[]>(port, '/getBookshelf')
  if (!Array.isArray(rawList)) return []

  const books: LegadoBook[] = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const bookUrl = typeof obj.bookUrl === 'string' ? obj.bookUrl : ''
    const name = typeof obj.name === 'string' ? obj.name : ''
    if (!bookUrl || !name) continue
    books.push({
      bookUrl,
      name,
      author: typeof obj.author === 'string' ? obj.author : '',
      origin: typeof obj.origin === 'string' ? obj.origin : '',
      durChapterIndex: typeof obj.durChapterIndex === 'number' ? obj.durChapterIndex : 0,
      durChapterPos: typeof obj.durChapterPos === 'number' ? obj.durChapterPos : 0,
      durChapterTitle: typeof obj.durChapterTitle === 'string' ? obj.durChapterTitle : '',
      totalChapterNum: typeof obj.totalChapterNum === 'number' ? obj.totalChapterNum : 0,
    })
  }
  return books
}

export async function fetchLegadoChapters(
  port: string | number,
  bookUrl: string,
): Promise<LegadoChapter[]> {
  const query = `/getChapterList?url=${encodeURIComponent(bookUrl)}`
  const rawList = await legadoGetJson<unknown[]>(port, query)
  if (!Array.isArray(rawList)) return []

  const chapters: LegadoChapter[] = []
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i]
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    chapters.push({
      index: typeof obj.index === 'number' ? obj.index : i,
      title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : `第 ${i + 1} 章`,
      url: typeof obj.url === 'string' ? obj.url : '',
    })
  }
  return chapters
}

export async function fetchLegadoChapterContent(
  port: string | number,
  bookUrl: string,
  chapterIndex: number,
): Promise<string> {
  const query = `/getBookContent?url=${encodeURIComponent(bookUrl)}&index=${chapterIndex}`
  const data = await legadoGetJson<string>(port, query)
  return typeof data === 'string' ? data : String(data ?? '')
}

export async function saveLegadoBookProgress(
  port: string | number,
  payload: LegadoProgressPayload,
): Promise<void> {
  const validPort = sanitizePort(port)
  const url = `http://127.0.0.1:${validPort}/saveBookProgress`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)

  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
  } catch {
    // Non-fatal: do not interrupt glasses reading if phone reader service pauses
  } finally {
    clearTimeout(timer)
  }
}

export interface LocalDownloadResult {
  readonly filePath: string
  readonly fileName: string
  readonly format: EbookFormat
  readonly sizeBytes: number
}

/**
 * Download an ebook (up to 32 MiB) from a local loopback HTTP server on 127.0.0.1
 * (e.g. Android file server / Termux / PC adb reverse), bypassing files.importFiles 128 KiB limit.
 */
export async function downloadLocalHttpEbook(
  portInput: string | number,
  rawPathInput: string,
  onProgress?: (received: number, total: number) => void,
): Promise<LocalDownloadResult> {
  const port = sanitizePort(portInput)
  const cleanedInput = rawPathInput.trim()
  if (!cleanedInput) {
    throw new Error('请输入文件名或路径，例如 book.epub 或 /novels/threebody.txt')
  }

  let normalizedPath = cleanedInput
  if (/^https?:\/\//i.test(cleanedInput)) {
    const parsed = new URL(cleanedInput)
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      throw new Error('仅支持本机回环地址 127.0.0.1（请在清单中声明其他域名）')
    }
    normalizedPath = `${parsed.pathname}${parsed.search}`
  } else if (!normalizedPath.startsWith('/')) {
    normalizedPath = `/${normalizedPath}`
  }

  const encodedPath = normalizedPath
    .split('/')
    .map(seg => (seg ? encodeURIComponent(decodeSafe(seg)) : ''))
    .join('/')

  const url = `http://127.0.0.1:${port}${encodedPath}`
  const rawBaseName = decodeSafe(normalizedPath.split('/').pop() || 'ebook.txt').split('?')[0]
  const format = detectFormat(rawBaseName)
  const safeExt = format === 'txt' && rawBaseName.toLowerCase().endsWith('.txt') ? 'txt' : format
  const targetPath = `books/dl_${Date.now()}.${safeExt}`

  await files.promises.mkdir('books', { recursive: true })
  const task = http.downloadFile({
    url,
    path: targetPath,
    overwrite: true,
  })
  const offProgress = task.onProgress(p => {
    onProgress?.(p.received ?? 0, p.total ?? 0)
  })

  try {
    const result = await task.done
    if (result.statusCode < 200 || result.statusCode >= 300) {
      try {
        await files.promises.unlink(targetPath)
      } catch {
        // Ignore cleanup failure
      }
      throw new Error(`本机下载失败（HTTP ${result.statusCode}），请确认文件路径正确`)
    }
    return {
      filePath: result.filePath || targetPath,
      fileName: rawBaseName,
      format,
      sizeBytes: result.size ?? 0,
    }
  } finally {
    offProgress()
  }
}

export interface LocalDirEntry {
  readonly name: string
  readonly path: string
  readonly isDir: boolean
  readonly format?: EbookFormat
  readonly sizeBytes?: number
}

const SUPPORTED_EXT_RE = /\.(epub|txt|docx|md|markdown|html|htm|xhtml|fb2|zip)$/i

export function parseHtmlDirectoryListing(html: string, currentPath: string): LocalDirEntry[] {
  const baseDir = currentPath.endsWith('/') ? currentPath : `${currentPath}/`
  const entries: LocalDirEntry[] = []
  const seen = new Set<string>()
  const anchorRe = /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi
  let match: RegExpExecArray | null

  while ((match = anchorRe.exec(html)) !== null) {
    const rawHref = (match[1] ?? match[2] ?? '').trim()
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('?') || /^https?:\/\//i.test(rawHref)) {
      continue
    }
    if (rawHref === '../' || rawHref === '..' || rawHref === './' || rawHref === '/') {
      continue
    }

    const cleanHref = rawHref.split('?')[0].split('#')[0]
    const isDir = cleanHref.endsWith('/')
    const fullPath = cleanHref.startsWith('/')
      ? cleanHref
      : `${baseDir}${cleanHref}`.replace(/\/{2,}/g, '/')

    const segments = fullPath.split('/').filter(Boolean)
    const rawName = segments[segments.length - 1] ?? ''
    const name = decodeSafe(rawName)
    if (!name || name.startsWith('.')) continue

    if (!isDir && !SUPPORTED_EXT_RE.test(name)) {
      continue
    }
    if (seen.has(fullPath)) continue
    seen.add(fullPath)

    entries.push({
      name: isDir ? `${name}/` : name,
      path: fullPath,
      isDir,
      format: isDir ? undefined : detectFormat(name),
    })
  }

  // Folders first, then files sorted alphabetically
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return entries
}

/**
 * Scan a local loopback HTTP directory on 127.0.0.1:<port> (e.g., ReadEra's Books folder
 * served by Android HTTP File Server, Termux python3 -m http.server, or readera_bridge.py).
 * Supports both JSON directory API and standard HTML directory index pages.
 */
export async function listLocalHttpDirectory(
  portInput: string | number,
  subPath = '/',
): Promise<LocalDirEntry[]> {
  const port = sanitizePort(portInput)
  let cleanPath = subPath.trim() || '/'
  if (!cleanPath.startsWith('/')) cleanPath = `/${cleanPath}`
  if (!cleanPath.endsWith('/')) cleanPath = `${cleanPath}/`

  const encodedPath = cleanPath
    .split('/')
    .map(seg => (seg ? encodeURIComponent(decodeSafe(seg)) : ''))
    .join('/')

  const url = `http://127.0.0.1:${port}${encodedPath}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json, text/html' },
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    const body = await response.text()
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()

    if (contentType.includes('application/json') || body.trim().startsWith('{') || body.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(body) as { items?: unknown[] } | unknown[]
        const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : []
        const list: LocalDirEntry[] = []
        for (const raw of arr) {
          if (!raw || typeof raw !== 'object') continue
          const obj = raw as Record<string, unknown>
          const name = typeof obj.name === 'string' ? obj.name : ''
          const path = typeof obj.path === 'string' ? obj.path : ''
          const isDir = Boolean(obj.isDir)
          if (!name || !path) continue
          if (!isDir && !SUPPORTED_EXT_RE.test(name)) continue
          list.push({
            name: isDir && !name.endsWith('/') ? `${name}/` : name,
            path,
            isDir,
            format: isDir ? undefined : detectFormat(name),
            sizeBytes: typeof obj.sizeBytes === 'number' ? obj.sizeBytes : undefined,
          })
        }
        return list
      } catch {
        // Fall through to HTML parser if body wasn't valid JSON
      }
    }

    return parseHtmlDirectoryListing(body, cleanPath)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('ECONNREFUSED') || msg.includes('abort') || msg.includes('connect')) {
      throw new Error(`未检测到本机 127.0.0.1:${port} 书库服务，请先在手机开启本地 HTTP 目录服务`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

function decodeSafe(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}
