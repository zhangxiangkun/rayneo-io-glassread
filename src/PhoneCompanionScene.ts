import {
  Button,
  Card,
  Column,
  Dimension,
  LazyColumn,
  Page,
  Progress,
  Row,
  Scroll,
  Section,
  Space,
  Tab,
  Text,
  TextField,
  UIScene,
  phoneShell,
  state,
  tabController,
  type DesignTokenOverrides,
  type Size,
  type UI,
} from 'rapp'
import { formatBadge, type EbookChapter } from './ebookParser'
import { type LegadoBook, type LocalDirEntry } from './legadoClient'
import { readerStore, type BookMeta } from './readerStore'

const colors = {
  background: 0x000000,
  surface: 0x161c1a,
  card: 0x1c2421,
  text: 0xf2fff8,
  muted: 0x9ab0a7,
  accent: 0x02c28d,
  track: 0x26332e,
}

function formatBookSubtitle(book: BookMeta): string {
  const kb = Math.max(1, Math.round(book.sizeBytes / 1024))
  const sizeText = kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`
  const chText = `第${book.chapterIndex + 1}/${Math.max(1, book.totalChapters)}章`
  const badge = book.source === 'builtin' ? '示例' : `${formatBadge(book.format)} · ${sizeText}`
  return `${badge} · ${chText}`
}

function formatDirEntrySubtitle(entry: LocalDirEntry): string {
  if (entry.isDir) return '文件夹 · 点击进入'
  const fmt = entry.format ? formatBadge(entry.format) : 'BOOK'
  if (typeof entry.sizeBytes === 'number' && entry.sizeBytes > 0) {
    const kb = Math.max(1, Math.round(entry.sizeBytes / 1024))
    const sizeText = kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`
    return `${fmt} · ${sizeText} · 点右侧直接镜上看`
  }
  return `${fmt} · 点右侧直接下载并在眼镜看`
}

function formatLegadoSubtitle(book: LegadoBook): string {
  const author = book.author ? `${book.author} · ` : ''
  const total = book.totalChapterNum > 0 ? `/${book.totalChapterNum}章` : '章'
  return `${author}读至第${book.durChapterIndex + 1}${total}`
}

export class PhoneCompanionScene extends UIScene {
  private readonly width = state(360)
  private readonly height = state(720)
  private readonly contentWidth = state(328)
  private readonly navBtnWidth = state(77)
  private readonly halfBtnWidth = state(148)
  private readonly thirdBtnWidth = state(94)
  private readonly tabBodyHeight = state(600)
  private readonly shelfListHeight = state(230)
  private readonly legadoListHeight = state(230)
  private readonly chapterListHeight = state(510)
  private readonly bookTextWidth = state(172)
  private readonly legadoTextWidth = state(224)
  private readonly portInputWidth = state(104)
  private readonly syncBtnWidth = state(188)

  private readonly tabs = tabController({ initialIndex: 0 })
  private readonly activeTabIndex = state(0)
  private offBack: (() => void) | undefined

  protected override designToken(): DesignTokenOverrides {
    return {
      colors: {
        primaryColor: 0x02a97b,
        focusColor: 0x02c28d,
      },
    }
  }

  protected override onCreate(): void {
    super.onCreate()
    void phoneShell.setPage('镜阅 Reader · 直连App', false)
    this.offBack = phoneShell.onBack(() => {
      if (this.activeTabIndex.get() !== 0) {
        this.selectTab(0)
      }
    })
    this.container.registerSceneCleanup(() => {
      this.offBack?.()
      this.offBack = undefined
    })
  }

  protected override onResize(size: Size): void {
    super.onResize(size)
    this.width.set(size.width)
    this.height.set(size.height)
    const cw = Math.max(280, size.width - 32)
    this.contentWidth.set(cw)
    this.navBtnWidth.set(Math.floor((cw - 18) / 4))
    this.halfBtnWidth.set(Math.floor((cw - 36) / 2))
    this.thirdBtnWidth.set(Math.floor((cw - 44) / 3))
    this.bookTextWidth.set(Math.max(120, cw - 156))
    this.legadoTextWidth.set(Math.max(150, cw - 104))
    this.portInputWidth.set(Math.max(88, Math.floor((cw - 36) * 0.34)))
    this.syncBtnWidth.set(Math.max(130, cw - 36 - this.portInputWidth.get()))
    const bodyH = Math.max(360, size.height - 84)
    this.tabBodyHeight.set(bodyH)
    this.shelfListHeight.set(Math.max(160, bodyH - 360))
    this.legadoListHeight.set(Math.max(160, bodyH - 360))
    this.chapterListHeight.set(Math.max(260, bodyH - 76))
  }

  private selectTab(index: number): void {
    this.activeTabIndex.set(index)
    this.tabs.select(index)
    const titles = [
      '镜阅 Reader · 直连App',
      '镜阅 Reader · 本地书架',
      '镜阅 Reader · 章节目录',
      '镜阅 Reader · 设置',
    ]
    void phoneShell.setPage(titles[index] ?? '镜阅 Reader', index !== 0)
  }

  protected override buildContent(): UI {
    return Page({ width: this.width, height: this.height }, [
      Column({}, [
        Row({ align: 'center' }, [
          Button({ label: '直连App' })
            .design({ kind: 'primary' })
            .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
            .onClick(() => this.selectTab(0)),
          Space(6),
          Button({ label: '书架' })
            .design({ kind: 'secondary' })
            .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
            .onClick(() => this.selectTab(1)),
          Space(6),
          Button({ label: '目录' })
            .design({ kind: 'secondary' })
            .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
            .onClick(() => this.selectTab(2)),
          Space(6),
          Button({ label: '设置' })
            .design({ kind: 'secondary' })
            .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
            .onClick(() => this.selectTab(3)),
        ]).style({
          width: this.contentWidth,
          height: 42,
        }),
        Space(10),

        Tab({ controller: this.tabs }, [
          this.ConnectTab(),
          this.ShelfTab(),
          this.ChaptersTab(),
          this.SettingsTab(),
        ]).style({
          width: this.contentWidth,
          height: this.tabBodyHeight,
        }),
      ]).style({
        width: Dimension.percent(1.0),
        height: Dimension.percent(1.0),
        padding: 16,
        background: colors.background,
      }),
    ]).design({})
  }

  /**
   * Tab 0:
   * 1) ReadEra / Android local book folder browser on 127.0.0.1:<port> (no typing filenames, up to 32 MiB!)
   * 2) Direct-connect to Android "阅读 (Legado)" app (zero manual import, bidirectional progress sync)
   */
  private ConnectTab(): UI {
    return Scroll({ axis: 'vertical' }, [
      Column({}, [
        Section('ReadEra / 手机书库目录直连（免手打文件名 · 最高 32MB）'),
        Space(6),
        Card({ width: this.contentWidth, padding: 14, backgroundColor: colors.card }, [
          Text({
            str: 'ReadEra 读的是你手机本地文件夹（如 Books / Download / ReadEra/Books）。在手机开启本机 HTTP 目录服务指向该文件夹后，点「扫描书库」即可直接选书并在眼镜上看（支持 EPUB / TXT / DOCX / MD / HTML / FB2 / ZIP）：',
          }).style({
            width: Dimension.percent(1.0),
            fontSize: 12,
            textColor: colors.muted,
          }),
          Space(8),
          Row({ align: 'center' }, [
            TextField({
              bind: readerStore.httpPort,
              placeholder: '端口 8080',
              keyboardType: 'number',
            })
              .design({})
              .style({ width: this.portInputWidth, height: 42, fontSize: 14 }),
            Space(8),
            Button({ label: '扫描书库目录' })
              .design({ kind: 'primary' })
              .style({ width: this.syncBtnWidth, height: 42, borderRadius: 10, fontSize: 14 })
              .onClick(() => {
                void readerStore.scanLocalDirectory('/')
              }),
          ]),
          Space(8),
          Row({ align: 'center' }, [
            Button({ label: '返回上一级' })
              .design({ kind: 'secondary' })
              .style({ width: this.portInputWidth, height: 34, borderRadius: 8, fontSize: 12 })
              .onClick(() => {
                void readerStore.goParentLocalDirectory()
              }),
            Space(8),
            Text({ str: readerStore.localDirPath, maxLines: 1 }).style({
              width: this.syncBtnWidth,
              height: 22,
              fontSize: 12,
              textColor: colors.accent,
            }),
          ]),
          Space(6),
          Text({ str: readerStore.httpStatus, maxLines: 2 }).style({
            width: Dimension.percent(1.0),
            fontSize: 12,
            textColor: colors.muted,
          }),
        ]).design({}),
        Space(8),

        // Interactive local folder & ebook list from 127.0.0.1:<port>
        LazyColumn<LocalDirEntry>({
          data: readerStore.localDirEntries,
          key: item => item.path,
          space: 6,
          estimatedItemSize: 66,
          item: entry =>
            Card({ width: this.contentWidth, padding: 11, backgroundColor: colors.surface }, [
              Row({ align: 'center' }, [
                Column({}, [
                  Text({ str: entry.name, maxLines: 1 }).style({
                    width: this.legadoTextWidth,
                    height: 22,
                    fontSize: 14,
                    textColor: colors.text,
                  }),
                  Space(3),
                  Text({ str: formatDirEntrySubtitle(entry), maxLines: 1 }).style({
                    width: this.legadoTextWidth,
                    height: 18,
                    fontSize: 12,
                    textColor: colors.muted,
                  }),
                ]),
                Space(8),
                Button({ label: entry.isDir ? '进入' : '镜上看' })
                  .design({ kind: entry.isDir ? 'secondary' : 'primary' })
                  .style({ width: 68, height: 36, borderRadius: 8, fontSize: 13 })
                  .onClick(() => {
                    void readerStore.openLocalDirEntry(entry)
                  }),
              ]),
            ]).design({}),
        }).style({
          width: this.contentWidth,
          height: this.legadoListHeight,
        }),
        Space(12),

        Section('直连「阅读 (Legado)」App（支持双向进度同步）'),
        Space(6),
        Card({ width: this.contentWidth, padding: 14, backgroundColor: colors.card }, [
          Text({
            str: '如果你也在手机使用开源「阅读(Legado)」，开启其 Web 服务后可直接同步全部书架与进度：',
          }).style({
            width: Dimension.percent(1.0),
            fontSize: 12,
            textColor: colors.muted,
          }),
          Space(8),
          Row({ align: 'center' }, [
            TextField({
              bind: readerStore.legadoPort,
              placeholder: '端口 1122',
              keyboardType: 'number',
            })
              .design({})
              .style({ width: this.portInputWidth, height: 42, fontSize: 14 }),
            Space(8),
            Button({ label: '同步阅读 App 书架' })
              .design({ kind: 'secondary' })
              .style({ width: this.syncBtnWidth, height: 42, borderRadius: 10, fontSize: 14 })
              .onClick(() => {
                void readerStore.refreshLegadoBookshelf()
              }),
          ]),
          Space(6),
          Text({ str: readerStore.legadoStatus, maxLines: 2 }).style({
            width: Dimension.percent(1.0),
            fontSize: 12,
            textColor: colors.accent,
          }),
        ]).design({}),
        Space(8),

        LazyColumn<LegadoBook>({
          data: readerStore.legadoBooks,
          key: item => item.bookUrl,
          space: 6,
          estimatedItemSize: 66,
          item: book =>
            Card({ width: this.contentWidth, padding: 11, backgroundColor: colors.surface }, [
              Row({ align: 'center' }, [
                Column({}, [
                  Text({ str: book.name, maxLines: 1 }).style({
                    width: this.legadoTextWidth,
                    height: 22,
                    fontSize: 14,
                    textColor: colors.text,
                  }),
                  Space(3),
                  Text({ str: formatLegadoSubtitle(book), maxLines: 1 }).style({
                    width: this.legadoTextWidth,
                    height: 18,
                    fontSize: 12,
                    textColor: colors.muted,
                  }),
                ]),
                Space(8),
                Button({ label: '镜上看' })
                  .design({ kind: 'primary' })
                  .style({ width: 68, height: 36, borderRadius: 8, fontSize: 13 })
                  .onClick(() => {
                    void readerStore.openLegadoBook(book)
                  }),
              ]),
            ]).design({}),
        }).style({
          width: this.contentWidth,
          height: 180,
        }),
        Space(16),
      ]),
    ]).style({
      width: this.contentWidth,
      height: this.tabBodyHeight,
    })
  }

  private ShelfTab(): UI {
    return Column({}, [
      Card({ width: this.contentWidth, padding: 14, backgroundColor: colors.card }, [
        Text({ str: readerStore.bookTitle, maxLines: 1 }).style({
          width: Dimension.percent(1.0),
          height: 24,
          fontSize: 17,
          textColor: colors.text,
        }),
        Space(4),
        Row({ align: 'center' }, [
          Text({ str: readerStore.chapterTitle, maxLines: 1 }).style({
            width: this.halfBtnWidth,
            height: 20,
            fontSize: 12,
            textColor: colors.muted,
          }),
          Space(8),
          Text({ str: readerStore.pageIndicator, maxLines: 1, align: 'end' }).style({
            width: this.halfBtnWidth,
            height: 20,
            fontSize: 12,
            textColor: colors.accent,
          }),
        ]),
        Space(8),
        Progress({ value: readerStore.progressPercent, min: 0, max: 100 }).style({
          width: Dimension.percent(1.0),
          height: 6,
          trackColor: colors.track,
          fillColor: colors.accent,
        }),
        Space(10),
        Row({ align: 'center' }, [
          Button({ label: '上一页' })
            .design({ kind: 'secondary' })
            .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 14 })
            .onClick(() => {
              void readerStore.prevPage()
            }),
          Space(8),
          Button({ label: '下一页' })
            .design({ kind: 'primary' })
            .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 14 })
            .onClick(() => {
              void readerStore.nextPage()
            }),
          Space(8),
          Button({ label: readerStore.autoButtonLabel })
            .design({ kind: 'secondary' })
            .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 14 })
            .onClick(() => {
              readerStore.toggleAutoPage()
            }),
        ]),
      ]).design({}),
      Space(10),

      Card({ width: this.contentWidth, padding: 12, backgroundColor: colors.surface }, [
        Row({ align: 'center' }, [
          Button({ label: '导入本地书 (≤128KB)' })
            .design({ kind: 'primary' })
            .style({ width: this.halfBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
            .onClick(() => {
              void readerStore.importLocalFiles()
            }),
          Space(8),
          Button({ label: '剪贴板导入文本' })
            .design({ kind: 'secondary' })
            .style({ width: this.halfBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
            .onClick(() => {
              void readerStore.importFromClipboard()
            }),
        ]),
        Space(6),
        Text({ str: readerStore.statusMessage, maxLines: 2 }).style({
          width: Dimension.percent(1.0),
          fontSize: 12,
          textColor: colors.muted,
        }),
      ]).design({}),
      Space(8),

      Text({ str: readerStore.shelfSummary, maxLines: 1 }).style({
        width: this.contentWidth,
        height: 20,
        fontSize: 13,
        textColor: colors.muted,
      }),
      Space(6),

      LazyColumn<BookMeta>({
        data: readerStore.books,
        key: item => item.id,
        space: 8,
        estimatedItemSize: 72,
        item: book =>
          Card({ width: this.contentWidth, padding: 12, backgroundColor: colors.card }, [
            Row({ align: 'center' }, [
              Column({}, [
                Text({ str: book.title, maxLines: 1 }).style({
                  width: this.bookTextWidth,
                  height: 22,
                  fontSize: 15,
                  textColor: colors.text,
                }),
                Space(4),
                Text({ str: formatBookSubtitle(book), maxLines: 1 }).style({
                  width: this.bookTextWidth,
                  height: 18,
                  fontSize: 12,
                  textColor: colors.muted,
                }),
              ]),
              Space(8),
              Button({ label: '阅读' })
                .design({ kind: 'primary' })
                .style({ width: 58, height: 36, borderRadius: 8, fontSize: 13 })
                .onClick(() => {
                  void readerStore.openBook(book.id, true)
                }),
              Space(6),
              Button({ label: '删' })
                .design({ kind: 'secondary' })
                .style({ width: 42, height: 36, borderRadius: 8, fontSize: 13 })
                .onClick(() => {
                  void readerStore.deleteBook(book.id)
                }),
            ]),
          ]).design({}),
      }).style({
        width: this.contentWidth,
        height: this.shelfListHeight,
      }),
    ]).style({
      width: this.contentWidth,
      height: this.tabBodyHeight,
    })
  }

  private ChaptersTab(): UI {
    return Column({}, [
      Text({ str: readerStore.bookTitle, maxLines: 1 }).style({
        width: this.contentWidth,
        height: 24,
        fontSize: 16,
        textColor: colors.text,
      }),
      Space(4),
      Text({ str: readerStore.chapterTitle, maxLines: 1 }).style({
        width: this.contentWidth,
        height: 20,
        fontSize: 13,
        textColor: colors.accent,
      }),
      Space(10),

      LazyColumn<EbookChapter>({
        data: readerStore.chapters,
        key: (item, idx) => `${idx}_${item.index}_${item.title}`,
        space: 6,
        estimatedItemSize: 48,
        item: (chapter, idx) =>
          Button({ label: chapter.title })
            .design({ kind: 'secondary' })
            .style({ width: this.contentWidth, height: 42, borderRadius: 10, fontSize: 14 })
            .onClick(() => {
              void readerStore.jumpToChapter(idx)
            }),
      }).style({
        width: this.contentWidth,
        height: this.chapterListHeight,
      }),
    ]).style({
      width: this.contentWidth,
      height: this.tabBodyHeight,
    })
  }

  private SettingsTab(): UI {
    return Scroll({ axis: 'vertical' }, [
      Column({}, [
        Section('点头 / 摇头头控翻页（眼镜 IMU）'),
        Space(6),
        Card({ width: this.contentWidth, padding: 14, backgroundColor: colors.card }, [
          Text({ str: readerStore.headStatus, maxLines: 2 }).style({
            width: Dimension.percent(1.0),
            fontSize: 13,
            textColor: colors.accent,
          }),
          Space(8),
          Button({ label: readerStore.headPhoneBtnLabel })
            .design({ kind: 'primary' })
            .style({ width: Dimension.percent(1.0), height: 42, borderRadius: 10, fontSize: 14 })
            .onClick(() => {
              void readerStore.toggleHeadControl()
            }),
          Space(8),
          Text({ str: readerStore.headSensitivityLabel, maxLines: 1 }).style({
            width: Dimension.percent(1.0),
            height: 20,
            fontSize: 12,
            textColor: colors.muted,
          }),
          Space(6),
          Row({ align: 'center' }, [
            Button({ label: '轻柔' })
              .design({ kind: 'secondary' })
              .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
              .onClick(() => readerStore.setHeadSensitivity('gentle')),
            Space(8),
            Button({ label: '标准' })
              .design({ kind: 'primary' })
              .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
              .onClick(() => readerStore.setHeadSensitivity('normal')),
            Space(8),
            Button({ label: '干脆' })
              .design({ kind: 'secondary' })
              .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
              .onClick(() => readerStore.setHeadSensitivity('firm')),
          ]),
          Space(8),
          Button({ label: readerStore.headAxisLabel })
            .design({ kind: 'secondary' })
            .style({ width: Dimension.percent(1.0), height: 38, borderRadius: 10, fontSize: 13 })
            .onClick(() => readerStore.cycleHeadAxis()),
          Space(6),
          Button({ label: readerStore.headMappingLabel })
            .design({ kind: 'secondary' })
            .style({ width: Dimension.percent(1.0), height: 38, borderRadius: 10, fontSize: 13 })
            .onClick(() => readerStore.toggleHeadInvert()),
          Space(8),
          Text({ str: readerStore.headLiveDebug, maxLines: 2 }).style({
            width: Dimension.percent(1.0),
            fontSize: 12,
            textColor: colors.muted,
          }),
        ]).design({}),
        Space(12),

        Section('眼镜端字号与行数'),
        Space(6),
        Card({ width: this.contentWidth, padding: 14, backgroundColor: colors.card }, [
          Text({ str: readerStore.fontFullLabel, maxLines: 1 }).style({
            width: Dimension.percent(1.0),
            height: 22,
            fontSize: 14,
            textColor: colors.accent,
          }),
          Space(10),
          Row({ align: 'center' }, [
            Button({ label: '小字' })
              .design({ kind: 'secondary' })
              .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 14 })
              .onClick(() => readerStore.setFontPreset('small')),
            Space(8),
            Button({ label: '中字' })
              .design({ kind: 'primary' })
              .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 14 })
              .onClick(() => readerStore.setFontPreset('medium')),
            Space(8),
            Button({ label: '大字' })
              .design({ kind: 'secondary' })
              .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 14 })
              .onClick(() => readerStore.setFontPreset('large')),
          ]),
        ]).design({}),
        Space(12),

        Section('自动翻页与章节控制'),
        Space(6),
        Card({ width: this.contentWidth, padding: 14, backgroundColor: colors.card }, [
          Text({ str: readerStore.autoSpeedLabel, maxLines: 1 }).style({
            width: Dimension.percent(1.0),
            height: 22,
            fontSize: 14,
            textColor: colors.text,
          }),
          Space(10),
          Button({ label: readerStore.autoPhoneLabel })
            .design({ kind: 'primary' })
            .style({ width: Dimension.percent(1.0), height: 42, borderRadius: 10, fontSize: 14 })
            .onClick(() => readerStore.toggleAutoPage()),
          Space(8),
          Button({ label: '切换翻页速度 (4s / 6s / 10s / 15s)' })
            .design({ kind: 'secondary' })
            .style({ width: Dimension.percent(1.0), height: 40, borderRadius: 10, fontSize: 14 })
            .onClick(() => readerStore.cycleAutoSpeed()),
          Space(8),
          Row({ align: 'center' }, [
            Button({ label: '上一章' })
              .design({ kind: 'secondary' })
              .style({ width: this.halfBtnWidth, height: 40, borderRadius: 10, fontSize: 14 })
              .onClick(() => {
                void readerStore.prevChapter()
              }),
            Space(8),
            Button({ label: '下一章' })
              .design({ kind: 'secondary' })
              .style({ width: this.halfBtnWidth, height: 40, borderRadius: 10, fontSize: 14 })
              .onClick(() => {
                void readerStore.nextChapter()
              }),
          ]),
        ]).design({}),
        Space(12),

        Section('「阅读 (Legado)」直连设置'),
        Space(6),
        Card({ width: this.contentWidth, padding: 14, backgroundColor: colors.card }, [
          Button({ label: readerStore.syncProgressLabel })
            .design({ kind: 'secondary' })
            .style({ width: Dimension.percent(1.0), height: 40, borderRadius: 10, fontSize: 13 })
            .onClick(() => readerStore.toggleSyncLegadoProgress()),
          Space(8),
          Row({ align: 'center' }, [
            Button({ label: '端口 1122' })
              .design({ kind: 'secondary' })
              .style({ width: this.halfBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
              .onClick(() => readerStore.setLegadoPortPreset('1122')),
            Space(8),
            Button({ label: '端口 1234' })
              .design({ kind: 'secondary' })
              .style({ width: this.halfBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
              .onClick(() => readerStore.setLegadoPortPreset('1234')),
          ]),
        ]).design({}),
        Space(16),
      ]),
    ]).style({
      width: this.contentWidth,
      height: this.tabBodyHeight,
    })
  }
}
