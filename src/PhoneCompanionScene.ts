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
  Text,
  TextField,
  UIScene,
  phoneShell,
  state,
  type DesignTokenOverrides,
  type Size,
  type UI,
} from 'rapp'
import { formatBadge, type EbookChapter } from './ebookParser'
import { type LegadoBook, type LocalDirEntry } from './legadoClient'
import { targetKindBadge, type OrcaTarget } from './orcaClient'
import { orcaStore, type OrcaCommandLogItem } from './orcaStore'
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

function formatOrcaTargetSubtitle(target: OrcaTarget): string {
  const ws = target.workspace ? ` · ${target.workspace}` : ''
  return `${targetKindBadge(target.kind)} · ${target.state}${ws}`
}

function formatOrcaLogSubtitle(item: OrcaCommandLogItem): string {
  const preview = item.replyText.replace(/\s+/g, ' ').slice(0, 60)
  return `${item.timeText} · ${item.targetLabel} · ${item.statusText} · ${preview}`
}

export class PhoneCompanionScene extends UIScene {
  private readonly width = state(360)
  private readonly height = state(720)
  private readonly contentWidth = state(328)
  private readonly navBtnWidth = state(60)
  private readonly halfBtnWidth = state(148)
  private readonly thirdBtnWidth = state(94)
  private readonly quarterBtnWidth = state(68)
  private readonly tabBodyHeight = state(600)
  private readonly shelfListHeight = state(230)
  private readonly legadoListHeight = state(230)
  private readonly chapterListHeight = state(510)
  private readonly bookTextWidth = state(172)
  private readonly legadoTextWidth = state(224)
  private readonly portInputWidth = state(104)
  private readonly syncBtnWidth = state(188)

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
    void phoneShell.setPage('镜阅 Reader · 书架与导入', false)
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
    const cw = Math.max(260, size.width - 36)
    this.contentWidth.set(cw)
    this.navBtnWidth.set(Math.floor((cw - 24) / 5))
    this.halfBtnWidth.set(Math.floor((cw - 44) / 2))
    this.thirdBtnWidth.set(Math.floor((cw - 52) / 3))
    this.quarterBtnWidth.set(Math.floor((cw - 58) / 4))
    this.bookTextWidth.set(Math.max(110, cw - 164))
    this.legadoTextWidth.set(Math.max(140, cw - 112))
    this.portInputWidth.set(Math.max(82, Math.floor((cw - 44) * 0.32)))
    this.syncBtnWidth.set(Math.max(120, cw - 44 - this.portInputWidth.get()))
    const bodyH = Math.max(360, size.height - 84)
    this.tabBodyHeight.set(bodyH)
    this.shelfListHeight.set(Math.max(160, bodyH - 380))
    this.legadoListHeight.set(Math.max(180, bodyH - 340))
    this.chapterListHeight.set(Math.max(260, bodyH - 76))
  }

  private selectTab(index: number): void {
    this.activeTabIndex.set(index)
    const titles = [
      '镜阅 Reader · 书架与导入',
      '镜阅 Reader · 章节目录',
      '镜阅 Reader · 设置',
      '镜阅 Reader · 高级直连',
      '镜阅 Reader · Orca 语音指挥',
    ]
    void phoneShell.setPage(titles[index] ?? '镜阅 Reader', index !== 0)
  }

  protected override buildContent(): UI {
    return Page({ width: this.width, height: this.height }, [
      Column({}, [
        Row({ align: 'center' }, [
          this.activeTabIndex.get() === 0
            ? Button({ label: '书架' })
                .design({ kind: 'primary' })
                .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                .onClick(() => this.selectTab(0))
            : Button({ label: '书架' })
                .design({ kind: 'secondary' })
                .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                .onClick(() => this.selectTab(0)),
          Space(6),
          this.activeTabIndex.get() === 1
            ? Button({ label: '目录' })
                .design({ kind: 'primary' })
                .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                .onClick(() => this.selectTab(1))
            : Button({ label: '目录' })
                .design({ kind: 'secondary' })
                .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                .onClick(() => this.selectTab(1)),
          Space(6),
          this.activeTabIndex.get() === 2
            ? Button({ label: '设置' })
                .design({ kind: 'primary' })
                .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                .onClick(() => this.selectTab(2))
            : Button({ label: '设置' })
                .design({ kind: 'secondary' })
                .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                .onClick(() => this.selectTab(2)),
          Space(6),
          this.activeTabIndex.get() === 3
            ? Button({ label: '直连' })
                .design({ kind: 'primary' })
                .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                .onClick(() => this.selectTab(3))
            : Button({ label: '直连' })
                .design({ kind: 'secondary' })
                .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                .onClick(() => this.selectTab(3)),
          Space(6),
          this.activeTabIndex.get() === 4
            ? Button({ label: 'Orca' })
                .design({ kind: 'primary' })
                .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                .onClick(() => this.selectTab(4))
            : Button({ label: 'Orca' })
                .design({ kind: 'secondary' })
                .style({ width: this.navBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                .onClick(() => this.selectTab(4)),
        ]).style({
          width: this.contentWidth,
          height: 42,
        }),
        Space(10),

        this.activeTabIndex.get() === 0
          ? this.ShelfTab()
          : this.activeTabIndex.get() === 1
            ? this.ChaptersTab()
            : this.activeTabIndex.get() === 2
              ? this.SettingsTab()
              : this.activeTabIndex.get() === 3
                ? this.ConnectTab()
                : this.OrcaTab(),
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
        Section('ReadEra / Termux 加密书库直连（无大小限制 · 全部格式）'),
        Space(6),
        Card({ width: this.contentWidth, padding: 14, backgroundColor: colors.card }, [
          Text({
            str: '在 Termux 运行 python readera_bridge.py，复制终端输出的 wss:// 配对码后点下方按钮一键配对（首次弹出授权请点允许）：',
          }).style({
            width: Dimension.percent(1.0),
            fontSize: 12,
            textColor: colors.muted,
          }),
          Space(8),
          TextField({
            bind: readerStore.wssPairingCode,
            placeholder: 'wss://127.0.0.1:8443/books#<64位指纹>',
          })
            .design({})
            .style({ width: Dimension.percent(1.0), height: 42, fontSize: 12 }),
          Space(8),
          Row({ align: 'center' }, [
            Button({ label: '粘贴配对码并连接' })
              .design({ kind: 'primary' })
              .style({ width: this.halfBtnWidth, height: 42, borderRadius: 10, fontSize: 13 })
              .onClick(() => {
                void readerStore.pasteAndConnectWssBridge()
              }),
            Space(8),
            Button({ label: '重连并扫描' })
              .design({ kind: 'secondary' })
              .style({ width: this.halfBtnWidth, height: 42, borderRadius: 10, fontSize: 13 })
              .onClick(() => {
                void readerStore.connectAndScanWssBridge('/')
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
          Text({ str: readerStore.httpStatus, maxLines: 3 }).style({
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
          Button({ label: '导入书包 / 电子书' })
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
        Text({ str: readerStore.statusMessage, maxLines: 3 }).style({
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
        Section('眼镜端字号与行数（可一次看更多）'),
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
            readerStore.fontPreset.get() === 'micro'
              ? Button({ label: '极小 12px' })
                  .design({ kind: 'primary' })
                  .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setFontPreset('micro'))
              : Button({ label: '极小 12px' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setFontPreset('micro')),
            Space(8),
            readerStore.fontPreset.get() === 'xs'
              ? Button({ label: '超小 15px' })
                  .design({ kind: 'primary' })
                  .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setFontPreset('xs'))
              : Button({ label: '超小 15px' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setFontPreset('xs')),
            Space(8),
            readerStore.fontPreset.get() === 'small'
              ? Button({ label: '小字 18px' })
                  .design({ kind: 'primary' })
                  .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setFontPreset('small'))
              : Button({ label: '小字 18px' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setFontPreset('small')),
          ]),
          Space(8),
          Row({ align: 'center' }, [
            readerStore.fontPreset.get() === 'medium'
              ? Button({ label: '中字 22px' })
                  .design({ kind: 'primary' })
                  .style({ width: this.halfBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setFontPreset('medium'))
              : Button({ label: '中字 22px' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.halfBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setFontPreset('medium')),
            Space(8),
            readerStore.fontPreset.get() === 'large'
              ? Button({ label: '大字 26px' })
                  .design({ kind: 'primary' })
                  .style({ width: this.halfBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setFontPreset('large'))
              : Button({ label: '大字 26px' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.halfBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setFontPreset('large')),
          ]),
        ]).design({}),
        Space(12),

        Section('点头 / 摇头头控翻页（眼镜 IMU）'),
        Space(6),
        Card({ width: this.contentWidth, padding: 14, backgroundColor: colors.card }, [
          Text({ str: readerStore.headStatus, maxLines: 2 }).style({
            width: Dimension.percent(1.0),
            fontSize: 13,
            textColor: colors.accent,
          }),
          Space(8),
          readerStore.headControlEnabled.get()
            ? Button({ label: readerStore.headPhoneBtnLabel })
                .design({ kind: 'primary' })
                .style({ width: Dimension.percent(1.0), height: 42, borderRadius: 10, fontSize: 14 })
                .onClick(() => {
                  void readerStore.toggleHeadControl()
                })
            : Button({ label: readerStore.headPhoneBtnLabel })
                .design({ kind: 'secondary' })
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
            readerStore.headSensitivity.get() === 'gentle'
              ? Button({ label: '轻柔' })
                  .design({ kind: 'primary' })
                  .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setHeadSensitivity('gentle'))
              : Button({ label: '轻柔' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setHeadSensitivity('gentle')),
            Space(8),
            readerStore.headSensitivity.get() === 'normal'
              ? Button({ label: '标准' })
                  .design({ kind: 'primary' })
                  .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setHeadSensitivity('normal'))
              : Button({ label: '标准' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setHeadSensitivity('normal')),
            Space(8),
            readerStore.headSensitivity.get() === 'firm'
              ? Button({ label: '干脆' })
                  .design({ kind: 'primary' })
                  .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setHeadSensitivity('firm'))
              : Button({ label: '干脆' })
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
          readerStore.autoPlaying.get()
            ? Button({ label: readerStore.autoPhoneLabel })
                .design({ kind: 'primary' })
                .style({ width: Dimension.percent(1.0), height: 42, borderRadius: 10, fontSize: 14 })
                .onClick(() => readerStore.toggleAutoPage())
            : Button({ label: readerStore.autoPhoneLabel })
                .design({ kind: 'secondary' })
                .style({ width: Dimension.percent(1.0), height: 42, borderRadius: 10, fontSize: 14 })
                .onClick(() => readerStore.toggleAutoPage()),
          Space(8),
          Row({ align: 'center' }, [
            readerStore.autoIntervalSec.get() === 4
              ? Button({ label: '4秒' })
                  .design({ kind: 'primary' })
                  .style({ width: this.quarterBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setAutoSpeed(4))
              : Button({ label: '4秒' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.quarterBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setAutoSpeed(4)),
            Space(6),
            readerStore.autoIntervalSec.get() === 6
              ? Button({ label: '6秒' })
                  .design({ kind: 'primary' })
                  .style({ width: this.quarterBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setAutoSpeed(6))
              : Button({ label: '6秒' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.quarterBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setAutoSpeed(6)),
            Space(6),
            readerStore.autoIntervalSec.get() === 10
              ? Button({ label: '10秒' })
                  .design({ kind: 'primary' })
                  .style({ width: this.quarterBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setAutoSpeed(10))
              : Button({ label: '10秒' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.quarterBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setAutoSpeed(10)),
            Space(6),
            readerStore.autoIntervalSec.get() === 15
              ? Button({ label: '15秒' })
                  .design({ kind: 'primary' })
                  .style({ width: this.quarterBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setAutoSpeed(15))
              : Button({ label: '15秒' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.quarterBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setAutoSpeed(15)),
          ]),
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
          readerStore.syncLegadoProgress.get()
            ? Button({ label: readerStore.syncProgressLabel })
                .design({ kind: 'primary' })
                .style({ width: Dimension.percent(1.0), height: 40, borderRadius: 10, fontSize: 13 })
                .onClick(() => readerStore.toggleSyncLegadoProgress())
            : Button({ label: readerStore.syncProgressLabel })
                .design({ kind: 'secondary' })
                .style({ width: Dimension.percent(1.0), height: 40, borderRadius: 10, fontSize: 13 })
                .onClick(() => readerStore.toggleSyncLegadoProgress()),
          Space(8),
          Row({ align: 'center' }, [
            readerStore.legadoPort.get() === '1122'
              ? Button({ label: '端口 1122' })
                  .design({ kind: 'primary' })
                  .style({ width: this.halfBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setLegadoPortPreset('1122'))
              : Button({ label: '端口 1122' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.halfBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setLegadoPortPreset('1122')),
            Space(8),
            readerStore.legadoPort.get() === '1234'
              ? Button({ label: '端口 1234' })
                  .design({ kind: 'primary' })
                  .style({ width: this.halfBtnWidth, height: 38, borderRadius: 10, fontSize: 13 })
                  .onClick(() => readerStore.setLegadoPortPreset('1234'))
              : Button({ label: '端口 1234' })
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

  /**
   * Tab 4: Orca Voice Command Companion
   * - Pair with desktop `tools/orca_bridge.py` via QR scan or clipboard paste
   * - Issue voice (RayNeo speechRecognition) or text commands to Orca Agents / Worktrees / Terminals
   * - Switch Glasses HUD directly to Orca Voice Mode & push replies to glasses
   */
  private OrcaTab(): UI {
    return Scroll({ axis: 'vertical' }, [
      Column({}, [
        Section('连接电脑 Orca（WSS 加密配对）'),
        Space(6),
        Card({ width: this.contentWidth, padding: 14, backgroundColor: colors.card }, [
          Text({
            str: '在运行 Orca 的电脑终端执行 python3 tools/orca_bridge.py，扫描终端二维码或粘贴 wss:// 配对码直连（支持局域网与 Tailscale）：',
          }).style({
            width: Dimension.percent(1.0),
            fontSize: 12,
            textColor: colors.muted,
          }),
          Space(8),
          TextField({
            bind: orcaStore.pairingCode,
            placeholder: 'wss://<电脑IP>:8444/orca#<64位指纹>',
          })
            .design({})
            .style({ width: Dimension.percent(1.0), height: 42, fontSize: 12 }),
          Space(8),
          Row({ align: 'center' }, [
            Button({ label: '粘贴并连接' })
              .design({ kind: 'primary' })
              .style({ width: this.halfBtnWidth, height: 42, borderRadius: 10, fontSize: 13 })
              .onClick(() => {
                void orcaStore.pasteAndConnect()
              }),
            Space(8),
            Button({ label: '扫码配对' })
              .design({ kind: 'secondary' })
              .style({ width: this.halfBtnWidth, height: 42, borderRadius: 10, fontSize: 13 })
              .onClick(() => {
                void orcaStore.scanAndConnect()
              }),
          ]),
          Space(8),
          Row({ align: 'center' }, [
            Button({ label: '重连/刷新' })
              .design({ kind: 'secondary' })
              .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
              .onClick(() => {
                if (orcaStore.connected.get()) {
                  void orcaStore.refreshTargets()
                } else {
                  void orcaStore.connectAndRefresh()
                }
              }),
            Space(8),
            Button({ label: '断开连接' })
              .design({ kind: 'secondary' })
              .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
              .onClick(() => {
                void orcaStore.disconnect()
              }),
            Space(8),
            orcaStore.glassesMode.get() === 'orca'
              ? Button({ label: '眼镜:Orca中' })
                  .design({ kind: 'primary' })
                  .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                  .onClick(() => orcaStore.enterReaderMode())
              : Button({ label: '切眼镜Orca' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.thirdBtnWidth, height: 38, borderRadius: 10, fontSize: 12 })
                  .onClick(() => {
                    readerStore.stopAutoPage()
                    orcaStore.enterOrcaMode()
                  }),
          ]),
          Space(8),
          Text({ str: orcaStore.hostSummary, maxLines: 1 }).style({
            width: Dimension.percent(1.0),
            fontSize: 12,
            textColor: colors.accent,
          }),
          Space(4),
          Text({ str: orcaStore.statusText, maxLines: 3 }).style({
            width: Dimension.percent(1.0),
            fontSize: 12,
            textColor: colors.muted,
          }),
        ]).design({}),
        Space(12),

        Section('语音 / 文字下发命令'),
        Space(6),
        Card({ width: this.contentWidth, padding: 14, backgroundColor: colors.card }, [
          Text({ str: orcaStore.selectedTargetLabel, maxLines: 1 }).style({
            width: Dimension.percent(1.0),
            fontSize: 15,
            textColor: colors.text,
          }),
          Space(2),
          Text({ str: orcaStore.selectedTargetMeta, maxLines: 1 }).style({
            width: Dimension.percent(1.0),
            fontSize: 12,
            textColor: colors.accent,
          }),
          Space(10),
          Row({ align: 'center' }, [
            Button({ label: orcaStore.voiceSourceLabel })
              .design({ kind: 'secondary' })
              .style({ width: this.thirdBtnWidth, height: 36, borderRadius: 8, fontSize: 11 })
              .onClick(() => orcaStore.cycleVoiceSource()),
            Space(8),
            Button({ label: orcaStore.voiceLanguageLabel })
              .design({ kind: 'secondary' })
              .style({ width: this.thirdBtnWidth, height: 36, borderRadius: 8, fontSize: 11 })
              .onClick(() => orcaStore.toggleVoiceLanguage()),
            Space(8),
            orcaStore.autoSendVoice.get()
              ? Button({ label: orcaStore.autoSendLabel })
                  .design({ kind: 'primary' })
                  .style({ width: this.thirdBtnWidth, height: 36, borderRadius: 8, fontSize: 11 })
                  .onClick(() => orcaStore.toggleAutoSendVoice())
              : Button({ label: orcaStore.autoSendLabel })
                  .design({ kind: 'secondary' })
                  .style({ width: this.thirdBtnWidth, height: 36, borderRadius: 8, fontSize: 11 })
                  .onClick(() => orcaStore.toggleAutoSendVoice()),
          ]),
          Space(10),
          orcaStore.isRecording.get()
            ? Row({ align: 'center' }, [
                Button({ label: orcaStore.phoneVoiceBtnLabel })
                  .design({ kind: 'primary' })
                  .style({ width: this.syncBtnWidth, height: 46, borderRadius: 10, fontSize: 14 })
                  .onClick(() => {
                    void orcaStore.finishVoiceCommand()
                  }),
                Space(8),
                Button({ label: '取消' })
                  .design({ kind: 'secondary' })
                  .style({ width: this.portInputWidth, height: 46, borderRadius: 10, fontSize: 14 })
                  .onClick(() => {
                    void orcaStore.cancelVoiceCommand()
                  }),
              ])
            : Button({ label: orcaStore.phoneVoiceBtnLabel })
                .design({ kind: 'primary' })
                .style({ width: Dimension.percent(1.0), height: 46, borderRadius: 10, fontSize: 14 })
                .onClick(() => {
                  void orcaStore.toggleVoiceCommand()
                }),
          Space(10),
          TextField({
            bind: orcaStore.commandDraft,
            placeholder: '语音识别内容会自动填到这里，也可直接输入命令...',
          })
            .design({})
            .style({ width: Dimension.percent(1.0), height: 44, fontSize: 13 }),
          Space(8),
          Row({ align: 'center' }, [
            Button({ label: '发送命令' })
              .design({ kind: 'primary' })
              .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 13 })
              .onClick(() => {
                void orcaStore.sendDraftCommand(false)
              }),
            Space(8),
            Button({ label: '插话(--now)' })
              .design({ kind: 'secondary' })
              .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 12 })
              .onClick(() => {
                void orcaStore.sendDraftCommand(true)
              }),
            Space(8),
            Button({ label: '拉最新回复' })
              .design({ kind: 'secondary' })
              .style({ width: this.thirdBtnWidth, height: 40, borderRadius: 10, fontSize: 12 })
              .onClick(() => {
                void orcaStore.pullLatestReply()
              }),
          ]),
        ]).design({}),
        Space(12),

        Section('Orca 目标列表（Agent / Worktree / 终端）'),
        Space(6),
        LazyColumn<OrcaTarget>({
          data: orcaStore.targets,
          key: item => item.id,
          space: 6,
          estimatedItemSize: 66,
          item: target =>
            Card({ width: this.contentWidth, padding: 11, backgroundColor: colors.surface }, [
              Row({ align: 'center' }, [
                Column({}, [
                  Text({ str: target.label, maxLines: 1 }).style({
                    width: this.legadoTextWidth,
                    height: 22,
                    fontSize: 14,
                    textColor: colors.text,
                  }),
                  Space(3),
                  Text({ str: formatOrcaTargetSubtitle(target), maxLines: 1 }).style({
                    width: this.legadoTextWidth,
                    height: 18,
                    fontSize: 12,
                    textColor: colors.muted,
                  }),
                ]),
                Space(8),
                orcaStore.selectedTargetId.get() === target.id
                  ? Button({ label: '当前' })
                      .design({ kind: 'primary' })
                      .style({ width: 68, height: 36, borderRadius: 8, fontSize: 13 })
                      .onClick(() => orcaStore.selectTarget(target))
                  : Button({ label: '选择' })
                      .design({ kind: 'secondary' })
                      .style({ width: 68, height: 36, borderRadius: 8, fontSize: 13 })
                      .onClick(() => orcaStore.selectTarget(target)),
              ]),
            ]).design({}),
        }).style({
          width: this.contentWidth,
          height: 210,
        }),
        Space(12),

        Section('最近语音指令与 Agent 回复'),
        Space(6),
        LazyColumn<OrcaCommandLogItem>({
          data: orcaStore.commandLogs,
          key: item => item.id,
          space: 6,
          estimatedItemSize: 70,
          item: logItem =>
            Card({ width: this.contentWidth, padding: 11, backgroundColor: colors.surface }, [
              Row({ align: 'center' }, [
                Column({}, [
                  Text({ str: logItem.commandText, maxLines: 1 }).style({
                    width: this.legadoTextWidth,
                    height: 22,
                    fontSize: 14,
                    textColor: colors.text,
                  }),
                  Space(3),
                  Text({ str: formatOrcaLogSubtitle(logItem), maxLines: 2 }).style({
                    width: this.legadoTextWidth,
                    height: 30,
                    fontSize: 11,
                    textColor: colors.muted,
                  }),
                ]),
                Space(8),
                Button({ label: '投眼镜' })
                  .design({ kind: 'secondary' })
                  .style({ width: 68, height: 36, borderRadius: 8, fontSize: 12 })
                  .onClick(() => orcaStore.showLogOnGlasses(logItem)),
              ]),
            ]).design({}),
        }).style({
          width: this.contentWidth,
          height: 210,
        }),
        Space(16),
      ]),
    ]).style({
      width: this.contentWidth,
      height: this.tabBodyHeight,
    })
  }
}
