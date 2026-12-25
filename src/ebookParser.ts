import {
  decodeTxtBytes,
  normalizeText,
  parseChapters,
  type ChapterInfo,
} from './txtParser'
import { ZipArchiveReader, type RandomAccessSource, type RawInflateFn } from './zipReader'

export type EbookFormat = 'txt' | 'epub' | 'docx' | 'md' | 'html' | 'fb2' | 'zip'

export interface EbookChapter {
  readonly index: number
  readonly title: string
  /** Optional internal path (used by EPUB / ZIP lazy loading) */
  readonly href?: string
  /** Optional start/end offsets into flat text content (used by TXT/MD/HTML/FB2/DOCX) */
  readonly startOffset?: number
  readonly endOffset?: number
}

export interface LoadedEbook {
  readonly format: EbookFormat
  readonly title: string
  readonly author?: string
  readonly chapters: readonly EbookChapter[]
  readonly hasGarbledChars: boolean
  loadChapterText(chapterIndex: number): Promise<string>
  close(): Promise<void>
}

export function detectFormat(fileNameOrPath: string): EbookFormat {
  const lower = fileNameOrPath.toLowerCase()
  if (lower.endsWith('.epub')) return 'epub'
  if (lower.endsWith('.docx')) return 'docx'
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'md'
  if (lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.xhtml')) return 'html'
  if (lower.endsWith('.fb2')) return 'fb2'
  if (lower.endsWith('.zip')) return 'zip'
  return 'txt'
}

export function formatBadge(format: EbookFormat): string {
  return format.toUpperCase()
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&ldquo;/gi, '“')
    .replace(/&rdquo;/gi, '”')
    .replace(/&lsquo;/gi, '‘')
    .replace(/&rsquo;/gi, '’')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = parseInt(hex, 16)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#([0-9]+);/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : ''
    })
}

export function htmlToPlainText(html: string): string {
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
  const source = bodyMatch ? bodyMatch[1] : html

  const stripped = source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|h[1-6]|li|blockquote|tr|section|article|pre)>/gi, '\n\n')
    .replace(/<(?:hr)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')

  const decoded = decodeHtmlEntities(stripped)
  const cleanedLines = decoded
    .split('\n')
    .map(line => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .join('\n')

  return normalizeText(cleanedLines)
}

function stripMarkdownSyntax(md: string): string {
  return normalizeText(
    md
      .replace(/^```[\s\S]*?^```/gm, block =>
        block.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, ''),
      )
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^>\s?/gm, '')
      .replace(/(\*\*|__)(.*?)\1/g, '$2')
      .replace(/(\*|_)(.*?)\1/g, '$2')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/^[-*_]{3,}\s*$/gm, ''),
  )
}

function resolveRelativePath(baseFilePath: string, relativeHref: string): string {
  const cleanHref = relativeHref.split('#')[0].split('?')[0]
  let decodedHref = cleanHref
  try {
    decodedHref = decodeURIComponent(cleanHref)
  } catch {
    // Keep raw path if percent-encoding is malformed
  }
  const baseParts = baseFilePath.replace(/\\/g, '/').split('/')
  baseParts.pop()
  const relParts = decodedHref.replace(/\\/g, '/').split('/')
  const out = [...baseParts]
  for (const part of relParts) {
    if (!part || part === '.') continue
    if (part === '..') {
      out.pop()
    } else {
      out.push(part)
    }
  }
  return out.join('/')
}

function extractXmlAttr(tag: string, attrName: string): string | undefined {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const match = tag.match(re)
  return match ? (match[1] ?? match[2]) : undefined
}

function parseNavTitles(xml: string, basePath: string): Map<string, string> {
  const titleMap = new Map<string, string>()

  // NCX format: <navPoint> ... <navLabel><text>Title</text></navLabel> <content src="..."/>
  const navPointRe = /<navPoint\b[\s\S]*?<\/navPoint>/gi
  let match: RegExpExecArray | null
  while ((match = navPointRe.exec(xml)) !== null) {
    const block = match[0]
    const labelMatch = block.match(/<text[^>]*>([\s\S]*?)<\/text>/i)
    const contentMatch = block.match(/<content\b[^>]*>/i)
    if (labelMatch && contentMatch) {
      const src = extractXmlAttr(contentMatch[0], 'src')
      const title = decodeHtmlEntities(labelMatch[1].replace(/<[^>]+>/g, '').trim())
      if (src && title) {
        const resolved = resolveRelativePath(basePath, src).toLowerCase()
        if (!titleMap.has(resolved)) {
          titleMap.set(resolved, title)
        }
      }
    }
  }

  // EPUB 3 nav.xhtml format: <a href="...">Title</a>
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
  while ((match = anchorRe.exec(xml)) !== null) {
    const href = extractXmlAttr(match[1], 'href')
    const title = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, '').trim())
    if (href && title) {
      const resolved = resolveRelativePath(basePath, href).toLowerCase()
      if (!titleMap.has(resolved)) {
        titleMap.set(resolved, title)
      }
    }
  }

  return titleMap
}

function buildFlatChapters(text: string, fallbackTitle: string): EbookChapter[] {
  const parsed: ChapterInfo[] = parseChapters(text)
  const chapters: EbookChapter[] = []
  for (let i = 0; i < parsed.length; i++) {
    const startOffset = parsed[i].charOffset
    const endOffset = i + 1 < parsed.length ? parsed[i + 1].charOffset : text.length
    chapters.push({
      index: i,
      title: parsed[i].title || fallbackTitle,
      startOffset,
      endOffset,
    })
  }
  if (chapters.length === 0) {
    return [{ index: 0, title: fallbackTitle, startOffset: 0, endOffset: text.length }]
  }
  return chapters
}

function createFlatTextEbook(
  format: EbookFormat,
  title: string,
  text: string,
  chapters: readonly EbookChapter[],
  hasGarbledChars: boolean,
  author?: string,
): LoadedEbook {
  return {
    format,
    title,
    author,
    chapters,
    hasGarbledChars,
    async loadChapterText(chapterIndex: number): Promise<string> {
      const ch = chapters[chapterIndex]
      if (!ch) return ''
      const start = ch.startOffset ?? 0
      const end = ch.endOffset ?? text.length
      return text.slice(start, end).trim()
    },
    async close(): Promise<void> {
      // No open file handle for flat text
    },
  }
}

export function parseMarkdownBook(raw: string, fallbackTitle: string): LoadedEbook {
  const normalized = normalizeText(raw)
  const headingRe = /^(#{1,3})\s+(.+)$/gm
  const headings: Array<{ title: string; offset: number }> = []
  let match: RegExpExecArray | null
  while ((match = headingRe.exec(normalized)) !== null) {
    headings.push({
      title: match[2].trim(),
      offset: match.index,
    })
  }

  if (headings.length >= 2) {
    const chapters: EbookChapter[] = []
    if (headings[0].offset > 40) {
      chapters.push({
        index: 0,
        title: '简介',
        startOffset: 0,
        endOffset: headings[0].offset,
      })
    }
    for (let i = 0; i < headings.length; i++) {
      const startOffset = headings[i].offset
      const endOffset = i + 1 < headings.length ? headings[i + 1].offset : normalized.length
      chapters.push({
        index: chapters.length,
        title: headings[i].title,
        startOffset,
        endOffset,
      })
    }
    return {
      format: 'md',
      title: headings[0]?.title || fallbackTitle,
      chapters,
      hasGarbledChars: false,
      async loadChapterText(idx: number): Promise<string> {
        const ch = chapters[idx]
        if (!ch) return ''
        return stripMarkdownSyntax(normalized.slice(ch.startOffset ?? 0, ch.endOffset ?? normalized.length))
      },
      async close(): Promise<void> {},
    }
  }

  const cleaned = stripMarkdownSyntax(normalized)
  return createFlatTextEbook('md', fallbackTitle, cleaned, buildFlatChapters(cleaned, '正文'), false)
}

export function parseHtmlBook(raw: string, fallbackTitle: string): LoadedEbook {
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const bookTitle = titleMatch
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) || fallbackTitle
    : fallbackTitle

  const plain = htmlToPlainText(raw)
  return createFlatTextEbook('html', bookTitle, plain, buildFlatChapters(plain, '正文'), false)
}

export function parseFb2Book(raw: string, fallbackTitle: string): LoadedEbook {
  const titleMatch = raw.match(/<book-title[^>]*>([\s\S]*?)<\/book-title>/i)
  const bookTitle = titleMatch
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) || fallbackTitle
    : fallbackTitle

  const bodyMatch = raw.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
  const body = bodyMatch ? bodyMatch[1] : raw

  const sectionRe = /<section\b[^>]*>([\s\S]*?)<\/section>/gi
  const sections: Array<{ title: string; text: string }> = []
  let match: RegExpExecArray | null
  while ((match = sectionRe.exec(body)) !== null) {
    const secHtml = match[1]
    // Skip outer wrapper sections that only contain nested sections
    if (/<section\b/i.test(secHtml)) continue
    const secTitleMatch = secHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    const secTitle = secTitleMatch
      ? decodeHtmlEntities(secTitleMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
      : `第 ${sections.length + 1} 节`
    const text = htmlToPlainText(secHtml)
    if (text.length > 0) {
      sections.push({ title: secTitle || `第 ${sections.length + 1} 节`, text })
    }
  }

  if (sections.length > 0) {
    const chapters: EbookChapter[] = sections.map((sec, idx) => ({
      index: idx,
      title: sec.title,
    }))
    return {
      format: 'fb2',
      title: bookTitle,
      chapters,
      hasGarbledChars: false,
      async loadChapterText(idx: number): Promise<string> {
        return sections[idx]?.text ?? ''
      },
      async close(): Promise<void> {},
    }
  }

  const plain = htmlToPlainText(body)
  return createFlatTextEbook('fb2', bookTitle, plain, buildFlatChapters(plain, '正文'), false)
}

export async function openEpubFromSource(
  source: RandomAccessSource,
  inflateRaw: RawInflateFn,
  fallbackTitle: string,
): Promise<LoadedEbook> {
  const zip = await ZipArchiveReader.open(source, inflateRaw)
  try {
    let opfPath = ''
    const containerEntry = zip.getEntry('META-INF/container.xml')
    if (containerEntry) {
      const containerXml = await zip.readEntryText(containerEntry.name)
      const rootfileMatch = containerXml.match(/<rootfile\b[^>]*>/i)
      if (rootfileMatch) {
        opfPath = extractXmlAttr(rootfileMatch[0], 'full-path') ?? ''
      }
    }
    if (!opfPath) {
      const fallbackOpf = zip.listEntries().find(e => e.name.toLowerCase().endsWith('.opf'))
      if (!fallbackOpf) {
        throw new Error('EPUB 中未找到 OPF 清单文件')
      }
      opfPath = fallbackOpf.name
    }

    const opfXml = await zip.readEntryText(opfPath)
    const titleMatch = opfXml.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i)
    const authorMatch = opfXml.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i)
    const title = titleMatch
      ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) || fallbackTitle
      : fallbackTitle
    const author = authorMatch
      ? decodeHtmlEntities(authorMatch[1].replace(/<[^>]+>/g, '').trim())
      : undefined

    const manifest = new Map<string, { href: string; mediaType: string; properties: string }>()
    const itemRe = /<item\b[^>]*>/gi
    let match: RegExpExecArray | null
    let ncxPath = ''
    let navPath = ''

    while ((match = itemRe.exec(opfXml)) !== null) {
      const tag = match[0]
      const id = extractXmlAttr(tag, 'id')
      const href = extractXmlAttr(tag, 'href')
      const mediaType = extractXmlAttr(tag, 'media-type') ?? ''
      const properties = extractXmlAttr(tag, 'properties') ?? ''
      if (id && href) {
        const resolved = resolveRelativePath(opfPath, href)
        manifest.set(id, { href: resolved, mediaType, properties })
        if (mediaType.includes('dtbncx') || resolved.toLowerCase().endsWith('.ncx')) {
          ncxPath = resolved
        }
        if (properties.split(/\s+/).includes('nav')) {
          navPath = resolved
        }
      }
    }

    const navTitles = new Map<string, string>()
    if (navPath && zip.getEntry(navPath)) {
      const navXml = await zip.readEntryText(navPath)
      for (const [k, v] of parseNavTitles(navXml, navPath)) {
        navTitles.set(k, v)
      }
    }
    if (ncxPath && zip.getEntry(ncxPath)) {
      const ncxXml = await zip.readEntryText(ncxPath)
      for (const [k, v] of parseNavTitles(ncxXml, ncxPath)) {
        if (!navTitles.has(k)) {
          navTitles.set(k, v)
        }
      }
    }

    const chapters: EbookChapter[] = []
    const itemrefRe = /<itemref\b[^>]*>/gi
    while ((match = itemrefRe.exec(opfXml)) !== null) {
      const idref = extractXmlAttr(match[0], 'idref')
      if (!idref) continue
      const item = manifest.get(idref)
      if (!item) continue
      const lowerHref = item.href.toLowerCase()
      const isDoc =
        item.mediaType.includes('html') ||
        lowerHref.endsWith('.xhtml') ||
        lowerHref.endsWith('.html') ||
        lowerHref.endsWith('.htm')
      if (!isDoc) continue
      if (!zip.getEntry(item.href)) continue

      const chTitle = navTitles.get(lowerHref) ?? `第 ${chapters.length + 1} 章`
      chapters.push({
        index: chapters.length,
        title: chTitle,
        href: item.href,
      })
    }

    if (chapters.length === 0) {
      // Fallback: collect all XHTML/HTML entries sorted by name
      const docEntries = zip
        .listEntries()
        .filter(e => /\.(xhtml|html|htm)$/i.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of docEntries) {
        chapters.push({
          index: chapters.length,
          title: navTitles.get(entry.name.toLowerCase()) ?? `第 ${chapters.length + 1} 章`,
          href: entry.name,
        })
      }
    }

    if (chapters.length === 0) {
      throw new Error('EPUB 中未找到可阅读的文本章节')
    }

    const chapterCache = new Map<number, string>()

    return {
      format: 'epub',
      title,
      author,
      chapters,
      hasGarbledChars: false,
      async loadChapterText(chapterIndex: number): Promise<string> {
        const cached = chapterCache.get(chapterIndex)
        if (cached !== undefined) return cached
        const ch = chapters[chapterIndex]
        if (!ch?.href) return ''
        const html = await zip.readEntryText(ch.href)
        const text = htmlToPlainText(html) || `（${ch.title} 无文字内容）`
        // Keep cache bounded to 5 recent chapters to preserve memory
        if (chapterCache.size >= 5) {
          const oldestKey = chapterCache.keys().next().value
          if (oldestKey !== undefined) chapterCache.delete(oldestKey)
        }
        chapterCache.set(chapterIndex, text)
        return text
      },
      async close(): Promise<void> {
        chapterCache.clear()
        await zip.close()
      },
    }
  } catch (err) {
    await zip.close()
    throw err
  }
}

export async function openZipTextCollectionFromSource(
  source: RandomAccessSource,
  inflateRaw: RawInflateFn,
  fallbackTitle: string,
): Promise<LoadedEbook> {
  const zip = await ZipArchiveReader.open(source, inflateRaw)
  try {
    // If ZIP is actually an EPUB renamed to .zip
    if (zip.getEntry('META-INF/container.xml')) {
      await zip.close()
      return openEpubFromSource(source, inflateRaw, fallbackTitle)
    }

    const readable = zip
      .listEntries()
      .filter(
        e =>
          !e.name.startsWith('__MACOSX/') &&
          /\.(txt|md|markdown|html|htm|xhtml|fb2)$/i.test(e.name),
      )
      .sort((a, b) => a.name.localeCompare(b.name))

    if (readable.length === 0) {
      throw new Error('ZIP 压缩包内未找到 TXT / MD / HTML / FB2 电子书文件')
    }

    const chapters: EbookChapter[] = readable.map((entry, idx) => {
      const base = entry.name.split('/').pop() ?? entry.name
      const cleanName = base.replace(/\.(txt|md|markdown|html|htm|xhtml|fb2)$/i, '')
      return {
        index: idx,
        title: cleanName || `文件 ${idx + 1}`,
        href: entry.name,
      }
    })

    return {
      format: 'zip',
      title: fallbackTitle,
      chapters,
      hasGarbledChars: false,
      async loadChapterText(chapterIndex: number): Promise<string> {
        const ch = chapters[chapterIndex]
        if (!ch?.href) return ''
        const bytes = await zip.readEntryBytes(ch.href)
        const decoded = decodeTxtBytes(bytes).text
        const fmt = detectFormat(ch.href)
        if (fmt === 'html' || fmt === 'fb2') {
          return htmlToPlainText(decoded)
        }
        if (fmt === 'md') {
          return stripMarkdownSyntax(decoded)
        }
        return decoded
      },
      async close(): Promise<void> {
        await zip.close()
      },
    }
  } catch (err) {
    await zip.close()
    throw err
  }
}

export async function openDocxFromSource(
  source: RandomAccessSource,
  inflateRaw: RawInflateFn,
  fallbackTitle: string,
): Promise<LoadedEbook> {
  const zip = await ZipArchiveReader.open(source, inflateRaw)
  try {
    const docEntry = zip.getEntry('word/document.xml')
    if (!docEntry) {
      throw new Error('无效的 DOCX 文档（缺少 word/document.xml）')
    }
    const xml = await zip.readEntryText(docEntry.name)
    const paragraphs: string[] = []
    const pRe = /<w:p\b[\s\S]*?<\/w:p>/gi
    let match: RegExpExecArray | null
    while ((match = pRe.exec(xml)) !== null) {
      const pXml = match[0]
      const runs: string[] = []
      const tRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/?>|<w:tab\b[^>]*\/?>/gi
      let tMatch: RegExpExecArray | null
      while ((tMatch = tRe.exec(pXml)) !== null) {
        if (tMatch[1] !== undefined) {
          runs.push(decodeHtmlEntities(tMatch[1]))
        } else if (/^<w:br/i.test(tMatch[0])) {
          runs.push('\n')
        } else {
          runs.push('  ')
        }
      }
      const line = runs.join('').trim()
      if (line) {
        paragraphs.push(line)
      }
    }
    const plain = normalizeText(paragraphs.join('\n\n')) || '（DOCX 文档中无文本内容）'
    return createFlatTextEbook('docx', fallbackTitle, plain, buildFlatChapters(plain, '正文'), false)
  } finally {
    await zip.close()
  }
}

export function openFlatBytesEbook(
  bytes: Uint8Array,
  format: EbookFormat,
  fallbackTitle: string,
): LoadedEbook {
  const decoded = decodeTxtBytes(bytes)
  if (format === 'md') {
    return parseMarkdownBook(decoded.text, fallbackTitle)
  }
  if (format === 'html') {
    return parseHtmlBook(decoded.text, fallbackTitle)
  }
  if (format === 'fb2') {
    return parseFb2Book(decoded.text, fallbackTitle)
  }
  return createFlatTextEbook(
    'txt',
    fallbackTitle,
    decoded.text,
    buildFlatChapters(decoded.text, '正文'),
    decoded.hasGarbledChars,
  )
}
