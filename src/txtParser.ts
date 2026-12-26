export type FontPreset = 'micro' | 'xs' | 'small' | 'medium' | 'large'

export interface FontPresetConfig {
  readonly id: FontPreset
  readonly label: string
  readonly shortLabel: string
  readonly fontSize: number
  readonly maxLines: number
  readonly unitsPerLine: number
}

export const FONT_PRESETS: Record<FontPreset, FontPresetConfig> = {
  micro: {
    id: 'micro',
    label: '极小 (12px · 8行)',
    shortLabel: '极小',
    fontSize: 12,
    maxLines: 8,
    unitsPerLine: 36,
  },
  xs: {
    id: 'xs',
    label: '超小 (15px · 7行)',
    shortLabel: '超小',
    fontSize: 15,
    maxLines: 7,
    unitsPerLine: 30,
  },
  small: {
    id: 'small',
    label: '小字 (18px · 5行)',
    shortLabel: '小字',
    fontSize: 18,
    maxLines: 5,
    unitsPerLine: 25,
  },
  medium: {
    id: 'medium',
    label: '中字 (22px · 4行)',
    shortLabel: '中字',
    fontSize: 22,
    maxLines: 4,
    unitsPerLine: 20,
  },
  large: {
    id: 'large',
    label: '大字 (26px · 3行)',
    shortLabel: '大字',
    fontSize: 26,
    maxLines: 3,
    unitsPerLine: 16,
  },
}

export const FONT_PRESET_ORDER: readonly FontPreset[] = ['micro', 'xs', 'small', 'medium', 'large']

export interface ChapterInfo {
  readonly index: number
  readonly title: string
  readonly charOffset: number
}

export interface TextPage {
  readonly pageIndex: number
  readonly startOffset: number
  readonly endOffset: number
  readonly text: string
}

export interface DecodeResult {
  readonly text: string
  readonly hasGarbledChars: boolean
}

/**
 * Decode raw TXT bytes into normalized UTF-8 string.
 * Handles UTF-8 BOM, UTF-16 LE/BE BOM, and flags replacement characters
 * so the UI can warn users about legacy GBK files.
 */
export function decodeTxtBytes(bytes: Uint8Array): DecodeResult {
  let raw = ''
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    raw = decodeUtf16(bytes.subarray(2), true)
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    raw = decodeUtf16(bytes.subarray(2), false)
  } else {
    const sliced =
      bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
        ? bytes.subarray(3)
        : bytes
    raw = new TextDecoder('utf-8').decode(sliced)
  }

  const normalized = normalizeText(raw)
  let badCount = 0
  const sampleLen = Math.min(normalized.length, 4000)
  for (let i = 0; i < sampleLen; i++) {
    if (normalized.charCodeAt(i) === 0xfffd) {
      badCount++
    }
  }
  return {
    text: normalized,
    hasGarbledChars: badCount >= 4,
  }
}

function decodeUtf16(bytes: Uint8Array, littleEndian: boolean): string {
  const chunks: string[] = []
  const len = bytes.length - (bytes.length % 2)
  for (let i = 0; i < len; i += 2) {
    const code = littleEndian
      ? (bytes[i] | (bytes[i + 1] << 8))
      : ((bytes[i] << 8) | bytes[i + 1])
    chunks.push(String.fromCharCode(code))
  }
  return chunks.join('')
}

export function normalizeText(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const CHAPTER_REGEX =
  /^(?:第[零〇一二三四五六七八九十百千万0-9]{1,9}[章节回卷部篇集节][^\n]{0,36}|(?:序章|序言|楔子|前言|引子|尾声|后记|番外)[^\n]{0,28}|Chapter\s+\d+[^\n]{0,40}|CHAPTER\s+\d+[^\n]{0,40}|[0-9]{1,4}[.、]\s*\S[^\n]{0,32})$/

export function parseChapters(content: string): ChapterInfo[] {
  const chapters: ChapterInfo[] = []
  let offset = 0
  const lines = content.split('\n')

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed.length > 0 && trimmed.length <= 48 && CHAPTER_REGEX.test(trimmed)) {
      chapters.push({
        index: chapters.length,
        title: trimmed,
        charOffset: offset,
      })
    }
    offset += line.length + 1
  }

  if (chapters.length === 0) {
    if (content.length <= 2400) {
      return [{ index: 0, title: '正文', charOffset: 0 }]
    }
    const step = 2000
    let idx = 0
    for (let pos = 0; pos < content.length; pos += step) {
      chapters.push({
        index: idx,
        title: `第 ${idx + 1} 节`,
        charOffset: pos,
      })
      idx++
    }
  } else if (chapters[0].charOffset > 80) {
    chapters.unshift({
      index: 0,
      title: '开篇',
      charOffset: 0,
    })
    return chapters.map((ch, idx) => ({ ...ch, index: idx }))
  }

  return chapters
}

function charVisualUnits(code: number): number {
  if (code <= 0x7f) {
    return 0.54
  }
  if (code >= 0xff61 && code <= 0xff9f) {
    return 0.58
  }
  return 1.0
}

/**
 * Paginate normalized text into HUD-friendly pages based on visual character width.
 * Tracks exact character offsets so switching font sizes stays on the same sentence.
 */
export function paginateText(content: string, preset: FontPreset): TextPage[] {
  if (!content) {
    return [{ pageIndex: 0, startOffset: 0, endOffset: 0, text: '（空白文档）' }]
  }

  const config = FONT_PRESETS[preset]
  const maxUnits = config.unitsPerLine
  const maxLines = config.maxLines

  const lines: Array<{ text: string; start: number; end: number }> = []
  let pos = 0
  const total = content.length

  while (pos < total) {
    const ch = content.charCodeAt(pos)
    if (ch === 10) {
      // Skip leading blank lines at start of document, otherwise keep soft paragraph break
      if (lines.length > 0 && lines[lines.length - 1].text !== '') {
        // Only insert paragraph gap if there's room and not excessive
        lines.push({ text: '', start: pos, end: pos + 1 })
      }
      pos++
      continue
    }

    let lineStart = pos
    let units = 0
    let cursor = pos
    let lastAsciiSpace = -1

    while (cursor < total) {
      const code = content.charCodeAt(cursor)
      if (code === 10) {
        break
      }
      const w = charVisualUnits(code)
      if (units + w > maxUnits && cursor > lineStart) {
        // Avoid breaking inside an English word when possible
        if (code <= 0x7f && lastAsciiSpace > lineStart + 4) {
          cursor = lastAsciiSpace + 1
        }
        break
      }
      if (code === 32) {
        lastAsciiSpace = cursor
      }
      units += w
      cursor++
    }

    const lineText = content.slice(lineStart, cursor).trimEnd()
    lines.push({ text: lineText, start: lineStart, end: cursor })
    pos = cursor
    if (pos < total && content.charCodeAt(pos) === 10) {
      pos++
    }
  }

  const pages: TextPage[] = []
  let i = 0
  while (i < lines.length) {
    // Trim blank spacer lines at top of each page
    while (i < lines.length && lines[i].text === '') {
      i++
    }
    if (i >= lines.length) break

    const pageLines: string[] = []
    const startOffset = lines[i].start
    let endOffset = lines[i].end

    while (i < lines.length && pageLines.length < maxLines) {
      const entry = lines[i]
      // Do not put a trailing blank line as the last line of a page
      if (entry.text === '' && pageLines.length === maxLines - 1) {
        i++
        break
      }
      pageLines.push(entry.text)
      endOffset = entry.end
      i++
    }

    while (pageLines.length > 1 && pageLines[pageLines.length - 1] === '') {
      pageLines.pop()
    }

    pages.push({
      pageIndex: pages.length,
      startOffset,
      endOffset,
      text: pageLines.join('\n'),
    })
  }

  if (pages.length === 0) {
    return [{ pageIndex: 0, startOffset: 0, endOffset: content.length, text: content }]
  }
  return pages
}

export function findPageForOffset(pages: readonly TextPage[], charOffset: number): number {
  if (pages.length <= 1 || charOffset <= 0) return 0
  let lo = 0
  let hi = pages.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const page = pages[mid]
    if (charOffset < page.startOffset) {
      hi = mid - 1
    } else if (charOffset >= page.endOffset && mid < pages.length - 1) {
      lo = mid + 1
    } else {
      return mid
    }
  }
  return Math.max(0, Math.min(pages.length - 1, lo))
}

export function findChapterForOffset(chapters: readonly ChapterInfo[], charOffset: number): ChapterInfo {
  if (chapters.length === 0) {
    return { index: 0, title: '正文', charOffset: 0 }
  }
  let current = chapters[0]
  for (let i = 1; i < chapters.length; i++) {
    if (chapters[i].charOffset <= charOffset) {
      current = chapters[i]
    } else {
      break
    }
  }
  return current
}
