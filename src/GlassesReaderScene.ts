import {
  Button,
  Column,
  Dimension,
  IMUEvent,
  KeyEvent,
  Progress,
  Row,
  Space,
  Text,
  UIScene,
  state,
  type DesignTokenOverrides,
  type InputEvent,
  type Size,
  type UI,
} from 'rapp'
import { orcaStore } from './orcaStore'
import { readerStore } from './readerStore'

const colors = {
  background: 0x000000,
  text: 0xf4fff9,
  accent: 0x02c28d,
  muted: 0x8fb3a5,
  track: 0x1d2b26,
}

export class GlassesReaderScene extends UIScene {
  private readonly width = state(540)
  private readonly height = state(220)
  private readonly innerWidth = state(516)
  private readonly headerLeftWidth = state(316)
  private readonly headerRightWidth = state(192)
  private readonly contentHeight = state(124)
  private readonly readerBtnWidth = state(68)
  private readonly readerPrimaryBtnWidth = state(76)
  private readonly orcaBtnWidth = state(80)
  private readonly orcaPrimaryBtnWidth = state(86)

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
    this.setFocusWrapEnabled(true)
    this.container.registerSceneCleanup(() => {
      readerStore.stopAutoPage()
      void readerStore.stopHeadControl()
      orcaStore.dispose()
    })
  }

  protected override onResize(size: Size): void {
    super.onResize(size)
    this.width.set(size.width)
    this.height.set(size.height)
    const inner = Math.max(240, size.width - 20)
    this.innerWidth.set(inner)
    this.headerLeftWidth.set(Math.max(120, Math.floor(inner * 0.6)))
    this.headerRightWidth.set(Math.max(88, inner - Math.floor(inner * 0.6) - 8))
    this.contentHeight.set(Math.max(68, size.height - 82))

    // Reader mode: 7 buttons with 5px gaps (30px total)
    const readerGapTotal = 30
    const readerUnit = Math.max(34, Math.floor((inner - readerGapTotal) / 7))
    this.readerBtnWidth.set(readerUnit)
    this.readerPrimaryBtnWidth.set(Math.max(readerUnit, inner - readerGapTotal - readerUnit * 6))

    // Orca mode: 6 buttons with 6px gaps (30px total)
    const orcaGapTotal = 30
    const orcaUnit = Math.max(40, Math.floor((inner - orcaGapTotal) / 6))
    this.orcaBtnWidth.set(orcaUnit)
    this.orcaPrimaryBtnWidth.set(Math.max(orcaUnit, inner - orcaGapTotal - orcaUnit * 5))
  }

  protected override onInputEvent(event: InputEvent): void {
    try {
      if (orcaStore.glassesMode.get() === 'orca') {
        if (event instanceof KeyEvent) {
          const key = (event.key ?? '').toLowerCase()
          if (key === 'arrowleft' || key === 'arrowup' || key === 'pageup') {
            orcaStore.prevHudPage()
          } else if (key === 'arrowright' || key === 'arrowdown' || key === 'pagedown') {
            orcaStore.nextHudPage()
          }
        }
        return
      }

      if (event instanceof IMUEvent) {
        readerStore.handleImuEvent(event)
        return
      }
      if (event instanceof KeyEvent) {
        const key = (event.key ?? '').toLowerCase()
        if (key === 'arrowleft' || key === 'arrowup' || key === 'pageup') {
          void readerStore.prevPage()
        } else if (key === 'arrowright' || key === 'arrowdown' || key === 'pagedown') {
          void readerStore.nextPage()
        }
      }
    } catch {
      // Never allow an input callback exception to interrupt glasses UI interaction.
    }
  }

  protected override buildContent(): UI {
    return Column({}, [
      orcaStore.glassesMode.get() === 'orca' ? this.OrcaHudView() : this.ReaderHudView(),
    ]).style({
      width: Dimension.percent(1.0),
      height: Dimension.percent(1.0),
      padding: 10,
      background: colors.background,
    })
  }

  private ReaderHudView(): UI {
    return Column({}, [
      Row({ align: 'center' }, [
        Text({ str: readerStore.headerLeft, maxLines: 1, gravity: 'centerStart' }).style({
          width: this.headerLeftWidth,
          height: 18,
          fontSize: 12,
          textColor: colors.muted,
        }),
        Space(8),
        Text({ str: readerStore.headerRight, maxLines: 1, align: 'end', gravity: 'centerEnd' }).style({
          width: this.headerRightWidth,
          height: 18,
          fontSize: 12,
          textColor: colors.accent,
        }),
      ]).style({
        width: this.innerWidth,
        height: 18,
      }),
      Space(4),

      Text({
        str: readerStore.pageText,
        maxLines: readerStore.maxLines,
        gravity: 'topStart',
      }).style({
        width: this.innerWidth,
        height: this.contentHeight,
        fontSize: readerStore.fontSize,
        textColor: colors.text,
      }),
      Space(4),

      Progress({
        value: readerStore.progressPercent,
        min: 0,
        max: 100,
      }).style({
        width: this.innerWidth,
        height: 4,
        trackColor: colors.track,
        fillColor: colors.accent,
      }),
      Space(6),

      Row({ align: 'center' }, [
        Button({ label: '上页' })
          .design({ kind: 'secondary' })
          .style({ width: this.readerBtnWidth, height: 32, borderRadius: 10, fontSize: 12 })
          .onClick(() => {
            void readerStore.prevPage()
          }),
        Space(5),
        Button({ label: '下页' })
          .design({ kind: 'primary' })
          .style({ width: this.readerPrimaryBtnWidth, height: 32, borderRadius: 10, fontSize: 12 })
          .onClick(() => {
            void readerStore.nextPage()
          }),
        Space(5),
        Button({ label: readerStore.headGlassesBtnLabel })
          .design({ kind: 'secondary' })
          .style({ width: this.readerBtnWidth, height: 32, borderRadius: 10, fontSize: 12 })
          .onClick(() => {
            void readerStore.toggleHeadControl()
          }),
        Space(5),
        Button({ label: readerStore.autoButtonLabel })
          .design({ kind: 'secondary' })
          .style({ width: this.readerBtnWidth, height: 32, borderRadius: 10, fontSize: 12 })
          .onClick(() => {
            readerStore.toggleAutoPage()
          }),
        Space(5),
        Button({ label: readerStore.fontShortLabel })
          .design({ kind: 'secondary' })
          .style({ width: this.readerBtnWidth, height: 32, borderRadius: 10, fontSize: 12 })
          .onClick(() => {
            readerStore.cycleFontPreset()
          }),
        Space(5),
        Button({ label: '换书' })
          .design({ kind: 'secondary' })
          .style({ width: this.readerBtnWidth, height: 32, borderRadius: 10, fontSize: 12 })
          .onClick(() => {
            void readerStore.nextBook()
          }),
        Space(5),
        Button({ label: 'Orca' })
          .design({ kind: 'secondary' })
          .style({ width: this.readerBtnWidth, height: 32, borderRadius: 10, fontSize: 12 })
          .onClick(() => {
            readerStore.stopAutoPage()
            orcaStore.enterOrcaMode()
          }),
      ]).style({
        width: this.innerWidth,
        height: 32,
      }),
    ]).style({
      width: Dimension.percent(1.0),
      height: Dimension.percent(1.0),
    })
  }

  private OrcaHudView(): UI {
    return Column({}, [
      Row({ align: 'center' }, [
        Text({ str: orcaStore.hudHeaderLeft, maxLines: 1, gravity: 'centerStart' }).style({
          width: this.headerLeftWidth,
          height: 18,
          fontSize: 12,
          textColor: colors.muted,
        }),
        Space(8),
        Text({ str: orcaStore.hudHeaderRight, maxLines: 1, align: 'end', gravity: 'centerEnd' }).style({
          width: this.headerRightWidth,
          height: 18,
          fontSize: 12,
          textColor: colors.accent,
        }),
      ]).style({
        width: this.innerWidth,
        height: 18,
      }),
      Space(4),

      Text({
        str: orcaStore.hudBodyText,
        maxLines: 6,
        gravity: 'topStart',
      }).style({
        width: this.innerWidth,
        height: this.contentHeight,
        fontSize: 18,
        textColor: colors.text,
      }),
      Space(4),

      Progress({
        value: orcaStore.hudProgressPercent,
        min: 0,
        max: 100,
      }).style({
        width: this.innerWidth,
        height: 4,
        trackColor: colors.track,
        fillColor: colors.accent,
      }),
      Space(6),

      Row({ align: 'center' }, [
        Button({ label: orcaStore.glassesVoiceBtnLabel })
          .design({ kind: 'primary' })
          .style({ width: this.orcaPrimaryBtnWidth, height: 32, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            void orcaStore.toggleVoiceCommand()
          }),
        Space(6),
        Button({ label: orcaStore.glassesActionBtnLabel })
          .design({ kind: 'secondary' })
          .style({ width: this.orcaBtnWidth, height: 32, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            void orcaStore.handleGlassesActionButton()
          }),
        Space(6),
        Button({ label: '目标' })
          .design({ kind: 'secondary' })
          .style({ width: this.orcaBtnWidth, height: 32, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            orcaStore.cycleTarget(1)
          }),
        Space(6),
        Button({ label: '拉回复' })
          .design({ kind: 'secondary' })
          .style({ width: this.orcaBtnWidth, height: 32, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            void orcaStore.pullLatestReply()
          }),
        Space(6),
        Button({ label: '翻页' })
          .design({ kind: 'secondary' })
          .style({ width: this.orcaBtnWidth, height: 32, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            orcaStore.nextHudPage()
          }),
        Space(6),
        Button({ label: '阅读' })
          .design({ kind: 'secondary' })
          .style({ width: this.orcaBtnWidth, height: 32, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            orcaStore.enterReaderMode()
          }),
      ]).style({
        width: this.innerWidth,
        height: 32,
      }),
    ]).style({
      width: Dimension.percent(1.0),
      height: Dimension.percent(1.0),
    })
  }
}
