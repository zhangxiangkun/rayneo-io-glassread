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
  private readonly smallBtnWidth = state(80)
  private readonly primaryBtnWidth = state(86)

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
    })
  }

  protected override onResize(size: Size): void {
    super.onResize(size)
    this.width.set(size.width)
    this.height.set(size.height)
    const inner = Math.max(240, size.width - 24)
    this.innerWidth.set(inner)
    this.headerLeftWidth.set(Math.max(120, Math.floor(inner * 0.6)))
    this.headerRightWidth.set(Math.max(88, inner - Math.floor(inner * 0.6) - 8))
    this.contentHeight.set(Math.max(64, size.height - 92))
    const gapTotal = 30
    const unit = Math.max(40, Math.floor((inner - gapTotal) / 6))
    this.smallBtnWidth.set(unit)
    this.primaryBtnWidth.set(Math.max(unit, inner - gapTotal - unit * 5))
  }

  protected override onInputEvent(event: InputEvent): void {
    try {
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
      Row({ align: 'center' }, [
        Text({ str: readerStore.headerLeft, maxLines: 1, gravity: 'centerStart' }).style({
          width: this.headerLeftWidth,
          height: 20,
          fontSize: 13,
          textColor: colors.muted,
        }),
        Space(8),
        Text({ str: readerStore.headerRight, maxLines: 1, align: 'end', gravity: 'centerEnd' }).style({
          width: this.headerRightWidth,
          height: 20,
          fontSize: 13,
          textColor: colors.accent,
        }),
      ]).style({
        width: this.innerWidth,
        height: 20,
      }),
      Space(6),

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
      Space(6),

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
      Space(8),

      Row({ align: 'center' }, [
        Button({ label: '上页' })
          .design({ kind: 'secondary' })
          .style({ width: this.smallBtnWidth, height: 34, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            void readerStore.prevPage()
          }),
        Space(6),
        Button({ label: '下页' })
          .design({ kind: 'primary' })
          .style({ width: this.primaryBtnWidth, height: 34, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            void readerStore.nextPage()
          }),
        Space(6),
        Button({ label: readerStore.headGlassesBtnLabel })
          .design({ kind: 'secondary' })
          .style({ width: this.smallBtnWidth, height: 34, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            void readerStore.toggleHeadControl()
          }),
        Space(6),
        Button({ label: readerStore.autoButtonLabel })
          .design({ kind: 'secondary' })
          .style({ width: this.smallBtnWidth, height: 34, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            readerStore.toggleAutoPage()
          }),
        Space(6),
        Button({ label: readerStore.fontShortLabel })
          .design({ kind: 'secondary' })
          .style({ width: this.smallBtnWidth, height: 34, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            readerStore.cycleFontPreset()
          }),
        Space(6),
        Button({ label: '换书' })
          .design({ kind: 'secondary' })
          .style({ width: this.smallBtnWidth, height: 34, borderRadius: 10, fontSize: 13 })
          .onClick(() => {
            void readerStore.nextBook()
          }),
      ]).style({
        width: this.innerWidth,
        height: 34,
      }),
    ]).style({
      width: Dimension.percent(1.0),
      height: Dimension.percent(1.0),
      padding: 12,
      background: colors.background,
    })
  }
}
