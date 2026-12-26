import {
  clipboard,
  files,
  IMUEvent,
  sensors,
  state,
  storage,
  Toast,
  type IMUComponentName,
  type IMULease,
} from 'rapp'
import { tryIngestGlassReadPart } from './bookPackMerger'
import {
  detectFormat,
  formatBadge,
  openFlatBytesEbook,
  type EbookChapter,
  type EbookFormat,
  type LoadedEbook,
} from './ebookParser'
import {
  HEAD_AXIS_LABELS,
  HEAD_AXIS_ORDER,
  HEAD_SENSITIVITIES,
  HeadGestureDetector,
  type HeadAxisProfile,
  type HeadSensitivity,
} from './headGesture'
import {
  downloadLocalHttpEbook,
  fetchLegadoBookshelf,
  fetchLegadoChapterContent,
  fetchLegadoChapters,
  listLocalHttpDirectory,
  saveLegadoBookProgress,
  type LegadoBook,
  type LocalDirEntry,
} from './legadoClient'
import { openLocalEbook } from './rappFileSource'
import {
  findPageForOffset,
  FONT_PRESET_ORDER,
  FONT_PRESETS,
  normalizeText,
  paginateText,
  type FontPreset,
  type TextPage,
} from './txtParser'
import { parseWssPairingCode, WssBridgeSession } from './wssBridgeClient'

export interface BookMeta {
  readonly id: string
  readonly title: string
  readonly author: string
  readonly source: 'builtin' | 'file'
  readonly format: EbookFormat
  readonly filePath: string
  readonly sizeBytes: number
  readonly chapterIndex: number
  readonly charOffset: number
  readonly totalChapters: number
  readonly updatedAt: number
}

interface ReaderPrefs {
  activeBookId: string
  fontPreset: FontPreset
  autoIntervalSec: number
  legadoPort: string
  httpPort: string
  wssPairingCode: string
  syncLegadoProgress: boolean
  headSensitivity: HeadSensitivity
  headAxisProfile: HeadAxisProfile
  headInvert: boolean
}

const KEY_SHELF = 'glassread_shelf_v2'
const KEY_PREFS = 'glassread_prefs_v2'
const DEMO_BOOK_ID = 'builtin_demo_guide'
const AUTO_SPEEDS = [4, 6, 10, 15] as const

const BUILTIN_DEMO_TEXT = `第一章 快速上手：旋钮与点头翻页

欢迎使用镜阅 Reader！戴上雷鸟 iO 眼镜即可直接看书。

转动右镜腿旋钮选中「下页」按确认键翻页；点「头控」开启后，轻点头回正翻下一页，轻摇头回正翻上一页。

第二章 连接手机里的 ReadEra 书库

ReadEra 读的是手机本地文件夹（如 Books / Download / ReadEra/Books）。在手机开启本机 HTTP 目录服务指向该文件夹后，到「直连App」页签点「扫描书库目录」，点击书名即可下载（最高 32 MB）并投送到眼镜阅读。

第三章 支持的电子书格式

现已原生支持 EPUB（按章懒加载）、TXT、DOCX、Markdown、HTML、FB2 与 ZIP 压缩包，也可在「书架」页签用剪贴板一键导入任意正文。祝你阅读愉快！`

function stripExtension(name: string): string {
  return name.replace(/\.(txt|md|markdown|epub|docx|html|htm|xhtml|fb2|zip|text)$/i, '').trim() || '未命名书籍'
}

// Keep Toast.show isolated inside its own leaf function so the RayNeo compiler
// only injects __requireBuildContext() here, never at the top of store methods
// invoked from onInputEvent / setInterval / background init.
function invokeToast(message: string, options?: Parameters<typeof Toast.show>[1]): void {
  Toast.show(message, options)
}

function safeToast(message: string, options?: Parameters<typeof Toast.show>[1]): void {
  try {
    invokeToast(message, options)
  } catch {
    // Ignore when called outside an active UIScene UI event context.
  }
}

function formatOverallPercent(
  chapterIndex: number,
  totalChapters: number,
  pageIndex: number,
  totalPages: number,
): number {
  const safeChapters = Math.max(1, totalChapters)
  const safePages = Math.max(1, totalPages)
  const ratio = (chapterIndex + (pageIndex + 1) / safePages) / safeChapters
  return Math.max(0, Math.min(100, Math.round(ratio * 100)))
}

export class ReaderStore {
  // Local bookshelf, ReadEra local directory listing, & Legado live bookshelf
  readonly books = state<BookMeta>([])
  readonly localDirEntries = state<LocalDirEntry>([])
  readonly localDirPath = state('/')
  readonly legadoBooks = state<LegadoBook>([])
  readonly chapters = state<EbookChapter>([])

  // Active reading HUD display states
  readonly activeBookId = state(DEMO_BOOK_ID)
  readonly bookTitle = state('镜阅使用指南 (示例)')
  readonly chapterTitle = state('第一章 快速上手：旋钮与点头翻页')
  readonly pageText = state('')
  readonly pageIndicator = state('1 / 1')
  readonly progressText = state('0%')
  readonly progressPercent = state(0)
  readonly headerLeft = state('镜阅使用指南')
  readonly headerRight = state('0% · 1/1')

  // Typography & HUD layout states
  readonly fontPreset = state('medium')
  readonly fontSize = state(FONT_PRESETS.medium.fontSize)
  readonly maxLines = state(FONT_PRESETS.medium.maxLines)
  readonly fontShortLabel = state(FONT_PRESETS.medium.shortLabel)
  readonly fontFullLabel = state(FONT_PRESETS.medium.label)

  // Auto-turn states
  readonly autoPlaying = state(false)
  readonly autoIntervalSec = state(6)
  readonly autoButtonLabel = state('自动')
  readonly autoPhoneLabel = state('开启自动翻页 (6秒/页)')
  readonly autoSpeedLabel = state('翻页间隔：6 秒/页')

  // Head-gesture IMU control states
  readonly headControlEnabled = state(false)
  readonly headGlassesBtnLabel = state('头控')
  readonly headPhoneBtnLabel = state('开启点头/摇头翻页')
  readonly headStatus = state('未开启 · 开启后轻点头下一页，轻摇头上一页')
  readonly headSensitivity = state('normal')
  readonly headSensitivityLabel = state('当前灵敏度：标准')
  readonly headAxisLabel = state(HEAD_AXIS_LABELS.xy)
  readonly headMappingLabel = state('动作映射：点头 → 下一页 / 摇头 → 上一页')
  readonly headLiveDebug = state('IMU 实时读数：开启头控后显示（用于校准轴向）')

  // Direct-connect (ReadEra local folder HTTP & Legado) states
  readonly legadoPort = state('1122')
  readonly legadoStatus = state('如使用「阅读(Legado)」，开启 Web 服务后可免导入直连并双向同步进度')
  readonly syncLegadoProgress = state(true)
  readonly syncProgressLabel = state('眼镜进度回传「阅读」App：已开启')

  readonly httpPort = state('8080')
  readonly httpFilePath = state('')
  readonly wssPairingCode = state('')
  readonly httpStatus = state('在 Termux 运行 readera_bridge.py 后，点「粘贴配对码并连接」即可免大小限制看书')

  // Local shelf status
  readonly statusMessage = state('支持 EPUB / TXT / DOCX / MD / HTML / FB2 / ZIP')
  readonly shelfSummary = state('本地书架共 1 本书')

  private currentFontPreset: FontPreset = 'medium'
  private currentHeadSensitivity: HeadSensitivity = 'normal'
  private currentHeadAxis: HeadAxisProfile = 'xy'
  private currentHeadInvert = false
  private readonly headDetector = new HeadGestureDetector()
  private readonly wssBridge = new WssBridgeSession()
  private imuLease: IMULease | null = null
  private imuUsesGyro = true
  private offImuStopped: (() => void) | undefined
  private lastDebugUpdateMs = 0

  private loadedEbook: LoadedEbook | null = null
  private activeLegadoBook: LegadoBook | null = null
  private currentChapterIndex = 0
  private currentChapterText = ''
  private pages: TextPage[] = []
  private currentPageIndex = 0
  private autoTimer: ReturnType<typeof setInterval> | undefined
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private legadoSyncTimer: ReturnType<typeof setTimeout> | undefined
  private hudFlashTimer: ReturnType<typeof setTimeout> | undefined
  private hudFlashText = ''
  private initialized = false
  private turningChapter = false

  constructor() {
    // Synchronously prepare the built-in guide so frame 0 renders immediately with zero bridge I/O.
    const bytes = new TextEncoder().encode(BUILTIN_DEMO_TEXT)
    const demoLoaded = openFlatBytesEbook(bytes, 'txt', '镜阅使用指南 (示例)')
    this.loadedEbook = demoLoaded
    this.chapters.set(demoLoaded.chapters)
    const firstCh = demoLoaded.chapters[0]
    const chText = firstCh
      ? BUILTIN_DEMO_TEXT.slice(firstCh.startOffset ?? 0, firstCh.endOffset ?? BUILTIN_DEMO_TEXT.length).trim()
      : BUILTIN_DEMO_TEXT
    this.currentChapterText = chText
    this.pages = paginateText(chText, this.currentFontPreset)
    this.currentChapterIndex = 0
    this.currentPageIndex = 0
    this.renderCurrentPage(false)
  }

  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true

    // Fetch prefs and bookshelf in parallel to minimize startup latency.
    const [savedPrefs, shelf] = await Promise.all([this.loadPrefs(), this.loadShelf()])
    this.applyFontPresetState(savedPrefs.fontPreset)
    this.autoIntervalSec.set(savedPrefs.autoIntervalSec)
    this.legadoPort.set(savedPrefs.legadoPort)
    this.httpPort.set(savedPrefs.httpPort)
    this.wssPairingCode.set(savedPrefs.wssPairingCode)
    this.syncLegadoProgress.set(savedPrefs.syncLegadoProgress)
    this.applyHeadConfig(savedPrefs.headSensitivity, savedPrefs.headAxisProfile, savedPrefs.headInvert)
    this.syncAutoLabels()
    this.syncLegadoLabel()

    this.books.set(shelf)
    this.updateShelfSummary(shelf)

    const targetBook = shelf.find(b => b.id === savedPrefs.activeBookId) ?? shelf[0]
    if (!targetBook) return

    // Skip redundant I/O if we are already displaying the built-in guide at its initial position.
    if (
      targetBook.id === DEMO_BOOK_ID &&
      targetBook.chapterIndex === 0 &&
      targetBook.charOffset === 0 &&
      savedPrefs.fontPreset === 'medium'
    ) {
      return
    }

    await this.openBook(targetBook.id, false)
  }

  private async loadPrefs(): Promise<ReaderPrefs> {
    const fallback: ReaderPrefs = {
      activeBookId: DEMO_BOOK_ID,
      fontPreset: 'medium',
      autoIntervalSec: 6,
      legadoPort: '1122',
      httpPort: '8080',
      wssPairingCode: '',
      syncLegadoProgress: true,
      headSensitivity: 'normal',
      headAxisProfile: 'xy',
      headInvert: false,
    }
    try {
      const raw = await storage.get(KEY_PREFS)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const obj = raw as Record<string, unknown>
        const preset: FontPreset = FONT_PRESET_ORDER.includes(obj.fontPreset as FontPreset)
          ? (obj.fontPreset as FontPreset)
          : fallback.fontPreset
        const sec =
          typeof obj.autoIntervalSec === 'number' && obj.autoIntervalSec >= 2 && obj.autoIntervalSec <= 60
            ? obj.autoIntervalSec
            : fallback.autoIntervalSec
        const headSensitivity: HeadSensitivity =
          obj.headSensitivity === 'gentle' ||
          obj.headSensitivity === 'normal' ||
          obj.headSensitivity === 'firm'
            ? obj.headSensitivity
            : fallback.headSensitivity
        const headAxisProfile: HeadAxisProfile = HEAD_AXIS_ORDER.includes(
          obj.headAxisProfile as HeadAxisProfile,
        )
          ? (obj.headAxisProfile as HeadAxisProfile)
          : fallback.headAxisProfile
        return {
          activeBookId: typeof obj.activeBookId === 'string' ? obj.activeBookId : fallback.activeBookId,
          fontPreset: preset,
          autoIntervalSec: sec,
          legadoPort: typeof obj.legadoPort === 'string' && obj.legadoPort ? obj.legadoPort : fallback.legadoPort,
          httpPort: typeof obj.httpPort === 'string' && obj.httpPort ? obj.httpPort : fallback.httpPort,
          wssPairingCode:
            typeof obj.wssPairingCode === 'string' ? obj.wssPairingCode : fallback.wssPairingCode,
          syncLegadoProgress:
            typeof obj.syncLegadoProgress === 'boolean'
              ? obj.syncLegadoProgress
              : fallback.syncLegadoProgress,
          headSensitivity,
          headAxisProfile,
          headInvert: typeof obj.headInvert === 'boolean' ? obj.headInvert : fallback.headInvert,
        }
      }
    } catch {
      // Fallback to defaults
    }
    return fallback
  }

  private async loadShelf(): Promise<BookMeta[]> {
    const demoBook: BookMeta = {
      id: DEMO_BOOK_ID,
      title: '镜阅使用指南 (示例)',
      author: 'GlassRead',
      source: 'builtin',
      format: 'txt',
      filePath: '@demo_book.txt',
      sizeBytes: 1600,
      chapterIndex: 0,
      charOffset: 0,
      totalChapters: 3,
      updatedAt: 0,
    }
    try {
      const raw = await storage.get(KEY_SHELF)
      if (Array.isArray(raw)) {
        const valid: BookMeta[] = []
        for (const item of raw) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue
          const obj = item as Record<string, unknown>
          if (typeof obj.id !== 'string' || typeof obj.filePath !== 'string') continue
          const rawFmt = typeof obj.format === 'string' ? obj.format : detectFormat(obj.filePath)
          const fmt: EbookFormat =
            rawFmt === 'epub' ||
            rawFmt === 'docx' ||
            rawFmt === 'md' ||
            rawFmt === 'html' ||
            rawFmt === 'fb2' ||
            rawFmt === 'zip'
              ? rawFmt
              : 'txt'
          valid.push({
            id: obj.id,
            title: typeof obj.title === 'string' ? obj.title : '未命名书籍',
            author: typeof obj.author === 'string' ? obj.author : '',
            source: obj.source === 'builtin' ? 'builtin' : 'file',
            format: fmt,
            filePath: obj.filePath,
            sizeBytes: typeof obj.sizeBytes === 'number' ? obj.sizeBytes : 0,
            chapterIndex: typeof obj.chapterIndex === 'number' ? obj.chapterIndex : 0,
            charOffset: typeof obj.charOffset === 'number' ? obj.charOffset : 0,
            totalChapters: typeof obj.totalChapters === 'number' ? obj.totalChapters : 1,
            updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : 0,
          })
        }
        const hasDemo = valid.some(b => b.id === DEMO_BOOK_ID)
        return hasDemo ? valid : [demoBook, ...valid]
      }
    } catch {
      // Fallback
    }
    return [demoBook]
  }

  private schedulePersist(): void {
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      void this.persistNow()
    }, 350)
  }

  private async persistNow(): Promise<void> {
    try {
      await storage.set(KEY_PREFS, {
        activeBookId: this.activeBookId.get(),
        fontPreset: this.currentFontPreset,
        autoIntervalSec: this.autoIntervalSec.get(),
        legadoPort: this.legadoPort.get(),
        httpPort: this.httpPort.get(),
        wssPairingCode: this.wssPairingCode.get(),
        syncLegadoProgress: this.syncLegadoProgress.get(),
        headSensitivity: this.currentHeadSensitivity,
        headAxisProfile: this.currentHeadAxis,
        headInvert: this.currentHeadInvert,
      })
      const serializedShelf = this.books.get().map(book => ({
        id: book.id,
        title: book.title,
        author: book.author,
        source: book.source,
        format: book.format,
        filePath: book.filePath,
        sizeBytes: book.sizeBytes,
        chapterIndex: book.chapterIndex,
        charOffset: book.charOffset,
        totalChapters: book.totalChapters,
        updatedAt: book.updatedAt,
      }))
      await storage.set(KEY_SHELF, serializedShelf)
    } catch {
      // Non-fatal
    }
  }

  private updateShelfSummary(list: readonly BookMeta[]): void {
    this.shelfSummary.set(`本地书架共 ${list.length} 本书`)
  }

  private applyFontPresetState(preset: FontPreset): void {
    const cfg = FONT_PRESETS[preset]
    this.currentFontPreset = preset
    this.fontPreset.set(preset)
    this.fontSize.set(cfg.fontSize)
    this.maxLines.set(cfg.maxLines)
    this.fontShortLabel.set(cfg.shortLabel)
    this.fontFullLabel.set(cfg.label)
  }

  private syncAutoLabels(): void {
    const playing = this.autoPlaying.get()
    const sec = this.autoIntervalSec.get()
    this.autoButtonLabel.set(playing ? '暂停' : '自动')
    this.autoPhoneLabel.set(playing ? `暂停自动翻页 (${sec}秒/页)` : `开启自动翻页 (${sec}秒/页)`)
    this.autoSpeedLabel.set(`翻页间隔：${sec} 秒/页`)
  }

  private syncLegadoLabel(): void {
    this.syncProgressLabel.set(
      this.syncLegadoProgress.get()
        ? '眼镜进度回传「阅读」App：已开启'
        : '眼镜进度回传「阅读」App：已关闭',
    )
  }

  toggleSyncLegadoProgress(): void {
    this.syncLegadoProgress.set(!this.syncLegadoProgress.get())
    this.syncLegadoLabel()
    this.schedulePersist()
  }

  setLegadoPortPreset(port: string): void {
    this.legadoPort.set(port)
    this.schedulePersist()
    safeToast(`直连端口已设为 ${port}`, { durationMs: 1400 })
  }

  private async closeCurrentBookHandle(): Promise<void> {
    if (this.loadedEbook) {
      try {
        await this.loadedEbook.close()
      } catch {
        // Ignore close errors
      }
      this.loadedEbook = null
    }
  }

  async openBook(bookId: string, persist = true): Promise<void> {
    this.stopAutoPage()
    const shelf = this.books.get()
    const book = shelf.find(b => b.id === bookId) ?? shelf[0]
    if (!book) return

    try {
      await this.closeCurrentBookHandle()
      this.activeLegadoBook = null
      this.pageText.set(`正在打开《${book.title}》...`)

      let loaded: LoadedEbook
      if (book.source === 'builtin') {
        const bytes = new TextEncoder().encode(BUILTIN_DEMO_TEXT)
        loaded = openFlatBytesEbook(bytes, 'txt', book.title)
      } else {
        loaded = await openLocalEbook(book.filePath, book.format, book.title)
      }

      this.loadedEbook = loaded
      this.activeBookId.set(book.id)
      const resolvedTitle = book.source === 'builtin' ? book.title : loaded.title || book.title
      this.bookTitle.set(resolvedTitle)
      this.chapters.set(loaded.chapters)

      this.updateBookMeta(book.id, prev => ({
        ...prev,
        title: resolvedTitle,
        author: loaded.author ?? prev.author,
        totalChapters: loaded.chapters.length,
      }))

      const safeChapter = Math.max(0, Math.min(loaded.chapters.length - 1, book.chapterIndex))
      await this.loadChapterIntoView(safeChapter, book.charOffset, false)

      if (loaded.hasGarbledChars) {
        const msg = '检测到部分乱码，建议转换为 UTF-8 或使用「直连阅读 App」打开'
        this.statusMessage.set(msg)
        safeToast(msg, { durationMs: 3200 })
      } else {
        this.statusMessage.set(`正在阅读 [${formatBadge(book.format)}] 《${resolvedTitle}》`)
      }

      if (persist) {
        this.schedulePersist()
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.pageText.set(`打开失败：${msg}`)
      this.statusMessage.set(`打开失败：${msg}`)
      safeToast(`打开失败：${msg}`, { durationMs: 2800 })
    }
  }

  /**
   * Connect directly to Android Legado (阅读) Web Service on 127.0.0.1:<port>
   * and fetch all books on the user's phone without manual importing.
   */
  async refreshLegadoBookshelf(): Promise<void> {
    const port = this.legadoPort.get().trim() || '1122'
    this.legadoStatus.set(`正在连接本机 127.0.0.1:${port}...`)
    try {
      const list = await fetchLegadoBookshelf(port)
      this.legadoBooks.set(list)
      this.schedulePersist()
      if (list.length === 0) {
        this.legadoStatus.set('已连接「阅读」App，但书架暂时为空')
        safeToast('已连接，但手机书架为空', { durationMs: 2000 })
      } else {
        this.legadoStatus.set(`已直连手机「阅读」App · 同步到 ${list.length} 本书（免导入）`)
        safeToast(`已同步 ${list.length} 本书`, { durationMs: 1800 })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.legadoStatus.set(msg)
      safeToast(msg, { durationMs: 3000 })
    }
  }

  /**
   * Open a book directly from Android Legado (阅读) App on the glasses!
   */
  async openLegadoBook(book: LegadoBook): Promise<void> {
    this.stopAutoPage()
    const port = this.legadoPort.get().trim() || '1122'

    try {
      await this.closeCurrentBookHandle()
      this.pageText.set(`正在从手机「阅读」加载《${book.name}》...`)
      this.legadoStatus.set(`正在获取《${book.name}》目录...`)

      const remoteChapters = await fetchLegadoChapters(port, book.bookUrl)
      if (remoteChapters.length === 0) {
        throw new Error('未获取到目录，请先在「阅读」App 中打开一次该书')
      }

      const mappedChapters: EbookChapter[] = remoteChapters.map(ch => ({
        index: ch.index,
        title: ch.title,
      }))

      this.activeLegadoBook = book
      this.activeBookId.set(`legado:${book.bookUrl}`)
      this.bookTitle.set(book.name)
      this.chapters.set(mappedChapters)

      const startChapter = Math.max(0, Math.min(mappedChapters.length - 1, book.durChapterIndex))
      await this.loadChapterIntoView(startChapter, book.durChapterPos, false)

      this.legadoStatus.set(`直连阅读中：《${book.name}》（共 ${mappedChapters.length} 章）`)
      safeToast(`已投送到眼镜：《${book.name}》`, { durationMs: 2000 })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.pageText.set(`直连失败：${msg}`)
      this.legadoStatus.set(`直连失败：${msg}`)
      safeToast(msg, { durationMs: 2800 })
    }
  }

  async pasteAndConnectWssBridge(): Promise<void> {
    try {
      this.httpStatus.set('正在读取剪贴板里的 Termux 配对码...')
      const raw = await clipboard.read()
      if (!raw || !raw.trim()) {
        const msg = '剪贴板为空，请先复制 Termux 终端里的 wss:// 配对码'
        this.httpStatus.set(msg)
        safeToast(msg, { durationMs: 2400 })
        return
      }
      const pairing = parseWssPairingCode(raw)
      this.wssPairingCode.set(pairing.normalizedCode)
      this.schedulePersist()
      await this.connectAndScanWssBridge('/')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.httpStatus.set(msg)
      safeToast(msg, { durationMs: 3000 })
    }
  }

  async connectAndScanWssBridge(subPath?: string): Promise<void> {
    const targetPath = subPath ?? this.localDirPath.get()
    try {
      const pairing = parseWssPairingCode(this.wssPairingCode.get())
      this.wssPairingCode.set(pairing.normalizedCode)
      this.httpStatus.set(
        this.wssBridge.isConnected
          ? `正在扫描书库 ${targetPath}...`
          : `正在建立加密连接（如弹出配对确认请点允许）...`,
      )
      await this.wssBridge.connect(pairing, status => {
        this.httpStatus.set(status)
      })
      const entries = await this.wssBridge.listDirectory(targetPath)
      this.localDirPath.set(targetPath.startsWith('/') ? targetPath : `/${targetPath}`)
      this.localDirEntries.set(entries)
      this.schedulePersist()
      if (entries.length === 0) {
        this.httpStatus.set(`目录 ${this.localDirPath.get()} 下暂无可阅读的电子书或子文件夹`)
      } else {
        const dirs = entries.filter(e => e.isDir).length
        const books = entries.length - dirs
        this.httpStatus.set(`已加密直连 · 目录 ${this.localDirPath.get()}：${books} 本书、${dirs} 个文件夹`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.httpStatus.set(msg)
      safeToast(msg, { durationMs: 3200 })
    }
  }

  async scanLocalDirectory(subPath?: string): Promise<void> {
    const targetPath = subPath ?? this.localDirPath.get()
    if (this.wssBridge.isConnected || this.wssPairingCode.get().trim().startsWith('wss://')) {
      await this.connectAndScanWssBridge(targetPath)
      return
    }

    const port = this.httpPort.get().trim() || '8080'
    this.httpStatus.set(`正在扫描 127.0.0.1:${port}${targetPath}...`)
    try {
      const entries = await listLocalHttpDirectory(port, targetPath)
      this.localDirPath.set(targetPath.startsWith('/') ? targetPath : `/${targetPath}`)
      this.localDirEntries.set(entries)
      this.schedulePersist()
      if (entries.length === 0) {
        this.httpStatus.set(`当前目录 (${this.localDirPath.get()}) 下没有可阅读的电子书或子目录`)
      } else {
        const dirs = entries.filter(e => e.isDir).length
        const books = entries.length - dirs
        this.httpStatus.set(`目录 ${this.localDirPath.get()}：发现 ${books} 本书、${dirs} 个文件夹（点书名即可镜上看）`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.httpStatus.set(msg)
      safeToast(msg, { durationMs: 3000 })
    }
  }

  async goParentLocalDirectory(): Promise<void> {
    const cur = this.localDirPath.get()
    const trimmed = cur.replace(/\/+$/, '')
    const lastSlash = trimmed.lastIndexOf('/')
    const parent = lastSlash <= 0 ? '/' : `${trimmed.slice(0, lastSlash)}/`
    await this.scanLocalDirectory(parent)
  }

  async openLocalDirEntry(entry: LocalDirEntry): Promise<void> {
    if (entry.isDir) {
      await this.scanLocalDirectory(entry.path)
      return
    }
    this.httpFilePath.set(entry.path)
    if (this.wssBridge.isConnected || this.wssPairingCode.get().trim().startsWith('wss://')) {
      await this.downloadFromWssBridge(entry.path)
      return
    }
    await this.downloadFromLocalHttp(entry.path)
  }

  async downloadFromWssBridge(virtualPath: string): Promise<void> {
    try {
      const pairing = parseWssPairingCode(this.wssPairingCode.get())
      if (!this.wssBridge.isConnected) {
        this.httpStatus.set('正在重连加密书库...')
        await this.wssBridge.connect(pairing)
      }
      this.httpStatus.set('正在加密传输电子书到镜阅...')
      let lastUiUpdate = 0
      const result = await this.wssBridge.downloadBook(virtualPath, (received, total) => {
        const now = Date.now()
        if (now - lastUiUpdate < 180 && received < total) return
        lastUiUpdate = now
        const kb = Math.round(received / 1024)
        const pct = total > 0 ? ` (${Math.round((received / total) * 100)}%)` : ''
        this.httpStatus.set(`正在传输：${kb} KB${pct}`)
      })

      const now = Date.now()
      const newBook: BookMeta = {
        id: `wss_${now}`,
        title: stripExtension(result.fileName),
        author: '',
        source: 'file',
        format: result.format,
        filePath: result.filePath,
        sizeBytes: result.sizeBytes,
        chapterIndex: 0,
        charOffset: 0,
        totalChapters: 1,
        updatedAt: now,
      }

      const merged = [newBook, ...this.books.get()]
      this.books.set(merged)
      this.updateShelfSummary(merged)
      await this.persistNow()

      const kb = Math.max(1, Math.round(result.sizeBytes / 1024))
      this.httpStatus.set(`传输完成：${result.fileName}（${kb} KB），正在眼镜端打开...`)
      await this.openBook(newBook.id, true)
      safeToast(`已同步到眼镜：《${newBook.title}》`, { durationMs: 2200 })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.httpStatus.set(`传输失败：${msg}`)
      safeToast(msg, { durationMs: 3200 })
    }
  }

  /**
   * Download a large ebook (up to 32 MiB) from local 127.0.0.1 HTTP server
   * to bypass files.importFiles 128 KiB limit.
   */
  async downloadFromLocalHttp(overridePath?: string): Promise<void> {
    const port = this.httpPort.get().trim() || '8080'
    const filePathInput = (overridePath ?? this.httpFilePath.get()).trim()

    try {
      this.httpStatus.set(`正在从 127.0.0.1:${port} 下载...`)
      const result = await downloadLocalHttpEbook(port, filePathInput, (received, total) => {
        const kb = Math.round(received / 1024)
        const pct = total > 0 ? ` (${Math.round((received / total) * 100)}%)` : ''
        this.httpStatus.set(`下载中：${kb} KB${pct}`)
      })

      const now = Date.now()
      const newBook: BookMeta = {
        id: `http_${now}`,
        title: stripExtension(result.fileName),
        author: '',
        source: 'file',
        format: result.format,
        filePath: result.filePath,
        sizeBytes: result.sizeBytes,
        chapterIndex: 0,
        charOffset: 0,
        totalChapters: 1,
        updatedAt: now,
      }

      const merged = [newBook, ...this.books.get()]
      this.books.set(merged)
      this.updateShelfSummary(merged)
      await this.persistNow()

      const kb = Math.max(1, Math.round(result.sizeBytes / 1024))
      this.httpStatus.set(`下载成功：${result.fileName}（${kb} KB），正在打开...`)
      await this.openBook(newBook.id, true)
      safeToast(`已下载并打开《${newBook.title}》`, { durationMs: 2200 })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.httpStatus.set(`下载失败：${msg}`)
      safeToast(msg, { durationMs: 3000 })
    }
  }

  private async loadChapterIntoView(
    chapterIndex: number,
    targetOffset: number,
    goToLastPage: boolean,
  ): Promise<void> {
    const chapterList = this.chapters.get()
    if (chapterList.length === 0) return

    const safeIdx = Math.max(0, Math.min(chapterList.length - 1, chapterIndex))
    const chapter = chapterList[safeIdx]
    this.currentChapterIndex = safeIdx
    this.chapterTitle.set(chapter.title)

    let text = ''
    if (this.activeLegadoBook) {
      const port = this.legadoPort.get().trim() || '1122'
      this.pageText.set(`加载章节：${chapter.title}...`)
      const raw = await fetchLegadoChapterContent(port, this.activeLegadoBook.bookUrl, chapter.index)
      text = normalizeText(raw) || `（${chapter.title} 无正文内容）`
    } else if (this.loadedEbook) {
      text = normalizeText(await this.loadedEbook.loadChapterText(safeIdx)) || `（${chapter.title} 无正文内容）`
    }

    this.currentChapterText = text
    this.pages = paginateText(text, this.currentFontPreset)
    this.currentPageIndex = goToLastPage
      ? Math.max(0, this.pages.length - 1)
      : findPageForOffset(this.pages, targetOffset)

    this.renderCurrentPage(true)
  }

  private updateBookMeta(bookId: string, updater: (prev: BookMeta) => BookMeta): void {
    const next = this.books.get().map(item => (item.id === bookId ? updater(item) : item))
    this.books.set(next)
    this.updateShelfSummary(next)
  }

  private renderCurrentPage(persistProgress = true): void {
    const totalPages = Math.max(1, this.pages.length)
    const idx = Math.max(0, Math.min(totalPages - 1, this.currentPageIndex))
    this.currentPageIndex = idx
    const page = this.pages[idx] ?? { pageIndex: 0, startOffset: 0, endOffset: 0, text: '' }

    const chapterList = this.chapters.get()
    const totalChapters = Math.max(1, chapterList.length)
    const chapter = chapterList[this.currentChapterIndex] ?? { index: 0, title: '正文' }

    const pct = formatOverallPercent(this.currentChapterIndex, totalChapters, idx, totalPages)
    const headMark = this.headControlEnabled.get() ? '头控 · ' : ''
    const autoMark = this.autoPlaying.get() ? 'AUTO · ' : ''
    const modeMark = this.activeLegadoBook ? '直连 · ' : ''

    this.pageText.set(page.text)
    this.chapterTitle.set(chapter.title)
    this.pageIndicator.set(`第${this.currentChapterIndex + 1}/${totalChapters}章 · ${idx + 1}/${totalPages}页`)
    this.progressText.set(`${pct}%`)
    this.progressPercent.set(pct)

    const shortTitle =
      this.bookTitle.get().length > 8
        ? `${this.bookTitle.get().slice(0, 8)}…`
        : this.bookTitle.get()
    const shortChapter =
      chapter.title.length > 13 ? `${chapter.title.slice(0, 13)}…` : chapter.title

    this.headerLeft.set(`${modeMark}${shortTitle} · ${shortChapter}`)
    const rightPrefix = this.hudFlashText ? `${this.hudFlashText} · ` : `${headMark}${autoMark}`
    this.headerRight.set(`${rightPrefix}${pct}% (${idx + 1}/${totalPages})`)

    if (this.activeLegadoBook) {
      if (persistProgress && this.syncLegadoProgress.get()) {
        this.scheduleLegadoProgressSync(chapter.index, page.startOffset, chapter.title)
      }
    } else {
      this.updateBookMeta(this.activeBookId.get(), prev => ({
        ...prev,
        chapterIndex: this.currentChapterIndex,
        charOffset: page.startOffset,
        updatedAt: Date.now(),
      }))
      if (persistProgress) {
        this.schedulePersist()
      }
    }
  }

  private scheduleLegadoProgressSync(chapterIdx: number, charPos: number, chapterTitle: string): void {
    const book = this.activeLegadoBook
    if (!book) return
    if (this.legadoSyncTimer !== undefined) {
      clearTimeout(this.legadoSyncTimer)
    }
    this.legadoSyncTimer = setTimeout(() => {
      this.legadoSyncTimer = undefined
      const port = this.legadoPort.get().trim() || '1122'
      void saveLegadoBookProgress(port, {
        name: book.name,
        author: book.author,
        durChapterIndex: chapterIdx,
        durChapterPos: charPos,
        durChapterTime: Date.now(),
        durChapterTitle: chapterTitle,
      })
    }, 800)
  }

  async nextPage(): Promise<boolean> {
    if (this.turningChapter) return false
    if (this.currentPageIndex < this.pages.length - 1) {
      this.currentPageIndex++
      this.renderCurrentPage(true)
      return true
    }

    // Seamlessly advance into next chapter!
    const totalChapters = this.chapters.get().length
    if (this.currentChapterIndex + 1 < totalChapters) {
      this.turningChapter = true
      try {
        await this.loadChapterIntoView(this.currentChapterIndex + 1, 0, false)
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        safeToast(`加载下一章失败：${msg}`, { durationMs: 2200 })
        return false
      } finally {
        this.turningChapter = false
      }
    }

    if (this.autoPlaying.get()) {
      this.stopAutoPage()
    }
    safeToast('已经是全书最后一页了', { durationMs: 1600 })
    return false
  }

  async prevPage(): Promise<boolean> {
    if (this.turningChapter) return false
    if (this.currentPageIndex > 0) {
      this.currentPageIndex--
      this.renderCurrentPage(true)
      return true
    }

    // Seamlessly go back to last page of previous chapter!
    if (this.currentChapterIndex > 0) {
      this.turningChapter = true
      try {
        await this.loadChapterIntoView(this.currentChapterIndex - 1, 0, true)
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        safeToast(`加载上一章失败：${msg}`, { durationMs: 2200 })
        return false
      } finally {
        this.turningChapter = false
      }
    }

    safeToast('已经是全书第一页了', { durationMs: 1600 })
    return false
  }

  async jumpToChapter(listPosition: number): Promise<void> {
    if (this.turningChapter) return
    const list = this.chapters.get()
    if (listPosition < 0 || listPosition >= list.length) return
    this.turningChapter = true
    try {
      await this.loadChapterIntoView(listPosition, 0, false)
      safeToast(`已跳转：${list[listPosition].title}`, { durationMs: 1500 })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      safeToast(`跳转章节失败：${msg}`, { durationMs: 2200 })
    } finally {
      this.turningChapter = false
    }
  }

  async nextChapter(): Promise<void> {
    const total = this.chapters.get().length
    if (this.currentChapterIndex + 1 < total) {
      await this.jumpToChapter(this.currentChapterIndex + 1)
    } else {
      safeToast('已是最后一章', { durationMs: 1500 })
    }
  }

  async prevChapter(): Promise<void> {
    if (this.currentChapterIndex > 0) {
      await this.jumpToChapter(this.currentChapterIndex - 1)
    } else {
      await this.jumpToChapter(0)
    }
  }

  setFontPreset(preset: FontPreset): void {
    if (this.currentFontPreset === preset) return
    const anchorOffset = this.pages[this.currentPageIndex]?.startOffset ?? 0
    this.applyFontPresetState(preset)
    this.pages = paginateText(this.currentChapterText, preset)
    this.currentPageIndex = findPageForOffset(this.pages, anchorOffset)
    this.renderCurrentPage(true)
    safeToast(`已切换为${FONT_PRESETS[preset].shortLabel}`, { durationMs: 1400 })
  }

  cycleFontPreset(): void {
    const idx = FONT_PRESET_ORDER.indexOf(this.currentFontPreset)
    const next = FONT_PRESET_ORDER[(idx + 1) % FONT_PRESET_ORDER.length]
    this.setFontPreset(next)
  }

  toggleAutoPage(): void {
    if (this.autoPlaying.get()) {
      this.stopAutoPage()
      safeToast('已暂停自动翻页', { durationMs: 1400 })
    } else {
      this.startAutoPage()
      safeToast(`自动翻页已开启（${this.autoIntervalSec.get()}秒/页）`, { durationMs: 1600 })
    }
  }

  private startAutoPage(): void {
    this.stopAutoPage()
    this.autoPlaying.set(true)
    this.syncAutoLabels()
    this.renderCurrentPage(false)
    this.autoTimer = setInterval(() => {
      void this.nextPage()
    }, this.autoIntervalSec.get() * 1000)
  }

  stopAutoPage(): void {
    if (this.autoTimer !== undefined) {
      clearInterval(this.autoTimer)
      this.autoTimer = undefined
    }
    if (this.autoPlaying.get()) {
      this.autoPlaying.set(false)
      this.syncAutoLabels()
      this.renderCurrentPage(false)
    } else {
      this.syncAutoLabels()
    }
  }

  setAutoSpeed(sec: number): void {
    this.autoIntervalSec.set(sec)
    this.syncAutoLabels()
    if (this.autoPlaying.get()) {
      this.startAutoPage()
    }
    this.schedulePersist()
    safeToast(`自动翻页间隔：${sec} 秒/页`, { durationMs: 1400 })
  }

  cycleAutoSpeed(): void {
    const cur = this.autoIntervalSec.get()
    const idx = AUTO_SPEEDS.indexOf(cur as (typeof AUTO_SPEEDS)[number])
    const next = AUTO_SPEEDS[(idx + 1) % AUTO_SPEEDS.length]
    this.setAutoSpeed(next)
  }

  async nextBook(): Promise<void> {
    // If reading from Legado live shelf, cycle through Legado books first
    const legadoList = this.legadoBooks.get()
    if (this.activeLegadoBook && legadoList.length > 1) {
      const idx = legadoList.findIndex(b => b.bookUrl === this.activeLegadoBook?.bookUrl)
      const next = legadoList[(idx + 1) % legadoList.length]
      await this.openLegadoBook(next)
      return
    }

    const list = this.books.get()
    if (list.length <= 1) {
      safeToast('本地书架只有 1 本书，可在手机端直连阅读 App 或导入电子书', { durationMs: 2400 })
      return
    }
    const idx = list.findIndex(b => b.id === this.activeBookId.get())
    const next = list[(idx + 1) % list.length]
    await this.openBook(next.id, true)
    safeToast(`切换书籍：《${next.title}》`, { durationMs: 1800 })
  }

  async importLocalFiles(): Promise<void> {
    try {
      this.statusMessage.set('正在打开安卓文件选择器（可多选最多 8 个分片）...')
      const entries = await files.importFiles({
        accept: ['zip', 'txt', 'md', 'epub', 'docx', 'html', 'htm', 'fb2'],
        multiple: true,
        maxFiles: 8,
      })

      if (!entries || entries.length === 0) {
        this.statusMessage.set('已取消导入')
        return
      }

      this.statusMessage.set(`正在处理所选的 ${entries.length} 个文件...`)
      const now = Date.now()
      const newBooks: BookMeta[] = []
      const partialProgress = new Map<
        string,
        {
          title: string
          receivedParts: readonly number[]
          missingParts: readonly number[]
          totalParts: number
        }
      >()

      for (let idx = 0; idx < entries.length; idx++) {
        const entry = entries[idx]
        if (entry.name.toLowerCase().endsWith('.zip')) {
          const ingest = await tryIngestGlassReadPart(entry.path)
          if (ingest.kind === 'complete') {
            partialProgress.delete(ingest.bookId)
            newBooks.push({
              id: `pack_${now}_${idx}`,
              title: ingest.title,
              author: '',
              source: 'file',
              format: 'txt',
              filePath: ingest.filePath,
              sizeBytes: ingest.sizeBytes,
              chapterIndex: 0,
              charOffset: 0,
              totalChapters: 1,
              updatedAt: now + idx,
            })
            continue
          }
          if (ingest.kind === 'partial') {
            partialProgress.set(ingest.bookId, {
              title: ingest.title,
              receivedParts: ingest.receivedParts,
              missingParts: ingest.missingParts,
              totalParts: ingest.totalParts,
            })
            continue
          }
        }

        newBooks.push({
          id: `book_${now}_${idx}`,
          title: stripExtension(entry.name),
          author: '',
          source: 'file',
          format: detectFormat(entry.name),
          filePath: entry.path,
          sizeBytes: entry.sizeBytes,
          chapterIndex: 0,
          charOffset: 0,
          totalChapters: 1,
          updatedAt: now + idx,
        })
      }

      if (newBooks.length > 0) {
        const merged = [...newBooks, ...this.books.get()]
        this.books.set(merged)
        this.updateShelfSummary(merged)
        await this.persistNow()

        await this.openBook(newBooks[0].id, true)
        const kb = Math.max(1, Math.round(newBooks[0].sizeBytes / 1024))
        const sizeLabel = kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`
        const tip =
          newBooks.length === 1
            ? `已合并导入《${newBooks[0].title}》（${sizeLabel}）并同步到眼镜`
            : `已导入 ${newBooks.length} 本书，正在阅读《${newBooks[0].title}》`
        this.statusMessage.set(tip)
        safeToast(tip, { durationMs: 2600 })
        return
      }

      if (partialProgress.size > 0) {
        const first = Array.from(partialProgress.values())[0]
        const gotText = first.receivedParts.join(',')
        const missText =
          first.missingParts.length <= 6
            ? first.missingParts.join(',')
            : `${first.missingParts.slice(0, 5).join(',')}等${first.missingParts.length}片`
        const tip = `《${first.title}》已收第 ${gotText} 片（${first.receivedParts.length}/${first.totalParts}），还差第 ${missText} 片（任意顺序导入均可自动按序拼接）`
        this.statusMessage.set(tip)
        safeToast(`已收 ${first.receivedParts.length}/${first.totalParts} 片，还差第 ${missText} 片`, {
          durationMs: 3200,
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const friendly =
        msg.includes('LIMIT') || msg.includes('SIZE') || msg.includes('maxBytes')
          ? '单文件超过 128 KB：请先在 Termux 运行 python pack_book.py 打包分片，再到 Download/GlassRead/ 多选导入！'
          : `导入失败：${msg}`
      this.statusMessage.set(friendly)
      safeToast(friendly, { durationMs: 3600 })
    }
  }

  async importFromClipboard(): Promise<void> {
    try {
      const raw = await clipboard.read()
      const text = raw ? normalizeText(raw) : ''
      if (!text) {
        this.statusMessage.set('剪贴板为空，请先复制文章或小说正文')
        safeToast('剪贴板里没有文本内容', { durationMs: 2000 })
        return
      }

      const now = Date.now()
      const id = `clip_${now}`
      const relPath = `books/${id}.txt`
      await files.promises.mkdir('books', { recursive: true })
      await files.promises.writeFile(relPath, text, 'utf8')

      const firstLine = text.split('\n')[0].trim()
      const title =
        firstLine.length > 0
          ? firstLine.length > 16
            ? `${firstLine.slice(0, 16)}…`
            : firstLine
          : `剪贴板摘录 ${new Date(now).toTimeString().slice(0, 5)}`

      const newBook: BookMeta = {
        id,
        title,
        author: '',
        source: 'file',
        format: 'txt',
        filePath: relPath,
        sizeBytes: text.length * 3,
        chapterIndex: 0,
        charOffset: 0,
        totalChapters: 1,
        updatedAt: now,
      }

      const merged = [newBook, ...this.books.get()]
      this.books.set(merged)
      this.updateShelfSummary(merged)
      await this.persistNow()

      await this.openBook(newBook.id, true)
      safeToast(`已从剪贴板创建《${title}》`, { durationMs: 2200 })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.statusMessage.set(`读取剪贴板失败：${msg}`)
      safeToast('未获得剪贴板权限或读取失败', { durationMs: 2400 })
    }
  }

  async deleteBook(bookId: string): Promise<void> {
    if (bookId === DEMO_BOOK_ID) {
      safeToast('内置示例指南不可删除', { durationMs: 1800 })
      return
    }
    const shelf = this.books.get()
    const target = shelf.find(b => b.id === bookId)
    if (!target) return

    if (this.activeBookId.get() === bookId) {
      await this.closeCurrentBookHandle()
    }

    const remaining = shelf.filter(b => b.id !== bookId)
    this.books.set(remaining)
    this.updateShelfSummary(remaining)

    if (target.source === 'file') {
      try {
        await files.promises.unlink(target.filePath)
      } catch {
        // Ignore missing file
      }
    }

    await this.persistNow()

    if (this.activeBookId.get() === bookId && remaining.length > 0) {
      await this.openBook(remaining[0].id, true)
    }
    safeToast(`已删除《${target.title}》`, { durationMs: 1600 })
  }

  private applyHeadConfig(
    sensitivity: HeadSensitivity,
    axis: HeadAxisProfile,
    invert: boolean,
  ): void {
    this.currentHeadSensitivity = sensitivity
    this.currentHeadAxis = axis
    this.currentHeadInvert = invert
    this.headDetector.setSensitivity(sensitivity)
    this.headDetector.setAxisProfile(axis)
    this.headSensitivity.set(sensitivity)
    this.headSensitivityLabel.set(`当前灵敏度：${HEAD_SENSITIVITIES[sensitivity].label}`)
    this.headAxisLabel.set(`传感器轴向：${HEAD_AXIS_LABELS[axis]}`)
    this.headMappingLabel.set(
      invert
        ? '动作映射：点头 → 上一页 / 摇头 → 下一页'
        : '动作映射：点头 → 下一页 / 摇头 → 上一页',
    )
  }

  setHeadSensitivity(level: HeadSensitivity): void {
    this.applyHeadConfig(level, this.currentHeadAxis, this.currentHeadInvert)
    this.schedulePersist()
    safeToast(`头控灵敏度：${HEAD_SENSITIVITIES[level].label}`, { durationMs: 1400 })
  }

  cycleHeadAxis(): void {
    const idx = HEAD_AXIS_ORDER.indexOf(this.currentHeadAxis)
    const next = HEAD_AXIS_ORDER[(idx + 1) % HEAD_AXIS_ORDER.length]
    this.applyHeadConfig(this.currentHeadSensitivity, next, this.currentHeadInvert)
    this.schedulePersist()
    safeToast(`已切换：${HEAD_AXIS_LABELS[next]}`, { durationMs: 1800 })
  }

  toggleHeadInvert(): void {
    this.applyHeadConfig(this.currentHeadSensitivity, this.currentHeadAxis, !this.currentHeadInvert)
    this.schedulePersist()
    safeToast(this.headMappingLabel.get(), { durationMs: 1800 })
  }

  private syncHeadControlUi(active: boolean, statusText?: string): void {
    this.headControlEnabled.set(active)
    this.headGlassesBtnLabel.set(active ? '头控✓' : '头控')
    this.headPhoneBtnLabel.set(active ? '关闭点头/摇头翻页' : '开启点头/摇头翻页')
    if (statusText !== undefined) {
      this.headStatus.set(statusText)
    }
    this.renderCurrentPage(false)
  }

  async toggleHeadControl(): Promise<void> {
    if (this.headControlEnabled.get()) {
      await this.stopHeadControl()
      safeToast('已关闭点头/摇头翻页', { durationMs: 1400 })
    } else {
      await this.startHeadControl()
    }
  }

  async startHeadControl(): Promise<void> {
    if (this.imuLease) return

    try {
      this.headStatus.set('正在检测眼镜 IMU 传感器能力...')
      const caps = await sensors.imu.capabilities({ target: 'glasses' })
      if (!caps.available || caps.components.length === 0) {
        const msg = '当前眼镜未连接或不支持 IMU 头控传感器'
        this.syncHeadControlUi(false, msg)
        safeToast(msg, { durationMs: 2600 })
        return
      }

      const hasGyro = caps.components.includes('gyroscope')
      const hasAccel = caps.components.includes('accelerometer')
      if (!hasGyro && !hasAccel) {
        const msg = '当前设备缺少陀螺仪与加速度计支持'
        this.syncHeadControlUi(false, msg)
        safeToast(msg, { durationMs: 2600 })
        return
      }

      const components: IMUComponentName[] = hasGyro ? ['gyroscope'] : ['accelerometer']
      this.imuUsesGyro = hasGyro

      const minHz = Math.max(1, caps.minFrequencyHz || 10)
      const maxHz = Math.max(minHz, caps.maxFrequencyHz || 50)
      const frequencyHz = Math.min(maxHz, Math.max(minHz, 20))
      const coordinateFrame = caps.coordinateFrames.includes('device')
        ? 'device'
        : (caps.coordinateFrames[0] ?? 'device')

      this.headDetector.reset()
      this.offImuStopped?.()
      this.offImuStopped = sensors.imu.onStopped(stopped => {
        if (stopped.target === 'glasses') {
          this.imuLease = null
          this.headDetector.reset()
          this.syncHeadControlUi(false, `头控已自动暂停（${stopped.reason}），回前台可重新开启`)
          this.headLiveDebug.set('IMU 已停止采集')
        }
      })

      this.imuLease = await sensors.imu.start({
        target: 'glasses',
        components,
        coordinateFrame,
        frequencyHz,
      })

      const sensorName = hasGyro ? '陀螺仪' : '加速度计'
      const msg = `头控已开启（${sensorName} ${this.imuLease.frequencyHz}Hz · ${this.imuLease.coordinateFrame}）· 轻点头下一页 / 轻摇头上一页`
      this.syncHeadControlUi(true, msg)
      safeToast('点头下一页 · 摇头上一页 已开启', { durationMs: 2000 })
    } catch (err) {
      this.offImuStopped?.()
      this.offImuStopped = undefined
      this.imuLease = null
      const msg = err instanceof Error ? err.message : String(err)
      const friendly = msg.includes('DENIED') || msg.includes('PERMISSION')
        ? '未授予传感器权限，请在手机授权后重试'
        : `开启头控失败：${msg}`
      this.syncHeadControlUi(false, friendly)
      safeToast(friendly, { durationMs: 2800 })
    }
  }

  private flashHud(text: string): void {
    this.hudFlashText = text
    if (this.hudFlashTimer !== undefined) {
      clearTimeout(this.hudFlashTimer)
    }
    this.hudFlashTimer = setTimeout(() => {
      this.hudFlashTimer = undefined
      this.hudFlashText = ''
      this.renderCurrentPage(false)
    }, 1200)
  }

  async stopHeadControl(): Promise<void> {
    this.offImuStopped?.()
    this.offImuStopped = undefined
    const lease = this.imuLease
    this.imuLease = null
    this.headDetector.reset()
    if (lease) {
      try {
        await lease.stop()
      } catch {
        // Ignore stop error if already stopped by host
      }
    }
    this.headLiveDebug.set('IMU 实时读数：已关闭')
    if (this.headControlEnabled.get()) {
      this.syncHeadControlUi(false, '头控已关闭 · 点击上方按钮可随时开启')
    }
  }

  handleImuEvent(event: IMUEvent): void {
    if (!this.headControlEnabled.get()) return
    const nowMs = Date.now()
    let gesture: 'nod' | 'shake' | null = null

    if (this.imuUsesGyro && event.gyroscope) {
      const g = event.gyroscope
      gesture = this.headDetector.feedGyroscope({ x: g.x, y: g.y, z: g.z, timeMs: nowMs })
      if (nowMs - this.lastDebugUpdateMs >= 350) {
        this.lastDebugUpdateMs = nowMs
        this.headLiveDebug.set(
          `陀螺仪 (rad/s) X:${g.x.toFixed(2)}  Y:${g.y.toFixed(2)}  Z:${g.z.toFixed(2)}`,
        )
      }
    } else if (event.accelerometer) {
      const a = event.accelerometer
      gesture = this.headDetector.feedAccelerometer({ x: a.x, y: a.y, z: a.z, timeMs: nowMs })
      if (nowMs - this.lastDebugUpdateMs >= 350) {
        this.lastDebugUpdateMs = nowMs
        this.headLiveDebug.set(
          `加速度 (m/s²) X:${a.x.toFixed(2)}  Y:${a.y.toFixed(2)}  Z:${a.z.toFixed(2)}`,
        )
      }
    }

    if (!gesture) return

    const goNext = this.currentHeadInvert ? gesture === 'shake' : gesture === 'nod'
    const gestureName = gesture === 'nod' ? '点头' : '摇头'
    if (goNext) {
      this.headStatus.set(`识别到「${gestureName}」→ 下一页`)
      this.flashHud(`${gestureName}·下页`)
      void this.nextPage()
    } else {
      this.headStatus.set(`识别到「${gestureName}」→ 上一页`)
      this.flashHud(`${gestureName}·上页`)
      void this.prevPage()
    }
  }

  dispose(): void {
    this.stopAutoPage()
    void this.stopHeadControl()
    void this.wssBridge.disconnect()
    if (this.hudFlashTimer !== undefined) {
      clearTimeout(this.hudFlashTimer)
      this.hudFlashTimer = undefined
    }
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
      void this.persistNow()
    }
    if (this.legadoSyncTimer !== undefined) {
      clearTimeout(this.legadoSyncTimer)
      this.legadoSyncTimer = undefined
    }
    void this.closeCurrentBookHandle()
  }
}

export const readerStore = new ReaderStore()
