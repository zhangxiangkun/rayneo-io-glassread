import {
  clipboard,
  scanner,
  speechRecognition,
  state,
  storage,
  Toast,
  type SpeechError,
  type SpeechResult,
  type SpeechSession,
  type SpeechSource,
} from 'rapp'
import {
  OrcaBridgeClient,
  parseOrcaPairingCode,
  targetKindBadge,
  type OrcaCommandResultEvent,
  type OrcaTarget,
} from './orcaClient'
import { paginateText, type TextPage } from './txtParser'

export interface OrcaCommandLogItem {
  readonly id: string
  readonly timeText: string
  readonly targetLabel: string
  readonly commandText: string
  readonly statusText: string
  readonly replyText: string
}

interface OrcaPrefs {
  pairingCode: string
  voiceSource: SpeechSource
  voiceLanguage: string
  autoSendVoice: boolean
}

const KEY_ORCA_PREFS = 'glassread_orca_prefs_v1'
const MAX_LOG_ITEMS = 12

function invokeToast(message: string, options?: Parameters<typeof Toast.show>[1]): void {
  Toast.show(message, options)
}

function safeToast(message: string, options?: Parameters<typeof Toast.show>[1]): void {
  try {
    invokeToast(message, options)
  } catch {
    // Ignore when invoked outside an active UIScene UI event context.
  }
}

function formatClock(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function formatVoiceSourceLabel(src: string): string {
  if (src === 'glasses') return '眼镜麦'
  if (src === 'phone') return '手机麦'
  return '自动'
}

export class OrcaStore {
  // Glasses HUD mode: 'reader' (default ebook reader) | 'orca' (Orca voice command HUD)
  readonly glassesMode = state('reader')

  // Connection & pairing states
  readonly pairingCode = state('')
  readonly connected = state(false)
  readonly connectionBadge = state('未连接')
  readonly statusText = state('未连接电脑 Orca。请在电脑运行 python3 tools/orca_bridge.py 后粘贴或扫码配对。')
  readonly hostSummary = state('等待配对电脑 Orca...')

  // Targets (agents / worktrees / terminals / repos)
  readonly targets = state<OrcaTarget>([])
  readonly selectedTargetId = state('')
  readonly selectedTargetLabel = state('未选择目标')
  readonly selectedTargetMeta = state('连接后自动拉取 Orca Agent / Worktree 列表')

  // Voice recognition & draft composer
  readonly voiceAvailable = state(true)
  readonly voiceSource = state('default')
  readonly voiceSourceLabel = state('麦克风：自动')
  readonly voiceLanguage = state('zh-CN')
  readonly voiceLanguageLabel = state('语言：中文')
  readonly autoSendVoice = state(true)
  readonly autoSendLabel = state('说完直发：开')

  readonly isRecording = state(false)
  readonly isRecognizing = state(false)
  readonly isSending = state(false)
  readonly commandDraft = state('')
  readonly liveTranscript = state('')

  // Glasses HUD display states
  readonly hudHeaderLeft = state('Orca · 未连接')
  readonly hudHeaderRight = state('待机')
  readonly hudBodyText = state(
    '欢迎使用 Orca 语音指挥！\n\n1. 在电脑运行：python3 tools/orca_bridge.py\n2. 在手机「Orca」页粘贴或扫码配对\n3. 戴上眼镜点下方「说话」即可用语音向 Claude / Codex / Worktree 下发命令。',
  )
  readonly hudProgressPercent = state(0)
  readonly glassesVoiceBtnLabel = state('说话')
  readonly glassesActionBtnLabel = state('发送')
  readonly phoneVoiceBtnLabel = state('按此开始语音下发命令')

  // Command history log
  readonly commandLogs = state<OrcaCommandLogItem>([])

  private readonly client = new OrcaBridgeClient()
  private initialized = false
  private prefs: OrcaPrefs = {
    pairingCode: '',
    voiceSource: 'default',
    voiceLanguage: 'zh-CN',
    autoSendVoice: true,
  }

  // Paginated reply text for Glasses HUD
  private hudSourceText = ''
  private hudPages: TextPage[] = []
  private hudPageIndex = 0

  // Active speechRecognition session bookkeeping
  private activeSpeechSessionId = ''
  private speechStartPending = false
  private speechFinishing = false
  private readonly segmentOrder = new Map<string, number>()
  private readonly segmentValues = new Map<string, { revision: number; text: string }>()
  private readonly earlyResults = new Map<string, SpeechResult[]>()
  private offSpeechResult: (() => void) | undefined
  private offSpeechState: (() => void) | undefined
  private offSpeechError: (() => void) | undefined

  constructor() {
    this.client.onAsyncResult(event => {
      this.handleAsyncCommandResult(event)
    })
    this.client.onDisconnect(reason => {
      this.connected.set(false)
      this.connectionBadge.set('已断开')
      this.statusText.set(`${reason}，请重新连接`)
      this.refreshHudPresentation()
    })
    this.setHudText(this.hudBodyText.get())
  }

  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true

    try {
      const raw = await storage.get<string>(KEY_ORCA_PREFS)
      const saved = typeof raw === 'string' && raw ? (JSON.parse(raw) as Partial<OrcaPrefs>) : null
      if (saved) {
        if (typeof saved.pairingCode === 'string') {
          this.prefs.pairingCode = saved.pairingCode
          this.pairingCode.set(saved.pairingCode)
        }
        if (saved.voiceSource === 'default' || saved.voiceSource === 'phone' || saved.voiceSource === 'glasses') {
          this.prefs.voiceSource = saved.voiceSource
        }
        if (typeof saved.voiceLanguage === 'string' && /^[a-z]{2,3}-[A-Za-z]{2,8}$/.test(saved.voiceLanguage)) {
          this.prefs.voiceLanguage = saved.voiceLanguage
        }
        if (typeof saved.autoSendVoice === 'boolean') {
          this.prefs.autoSendVoice = saved.autoSendVoice
        }
      }
    } catch {
      // Use defaults on first launch
    }

    this.syncPreferenceLabels()
    await this.probeSpeechCapabilities()
    this.refreshHudPresentation()
  }

  // ---- Mode Switching ----

  enterOrcaMode(): void {
    this.glassesMode.set('orca')
    this.refreshHudPresentation()
  }

  enterReaderMode(): void {
    if (this.isRecording.get() || this.isRecognizing.get()) {
      void this.cancelVoiceCommand()
    }
    this.glassesMode.set('reader')
  }

  toggleGlassesMode(): void {
    if (this.glassesMode.get() === 'orca') {
      this.enterReaderMode()
    } else {
      this.enterOrcaMode()
    }
  }

  // ---- Preferences ----

  private syncPreferenceLabels(): void {
    this.voiceSource.set(this.prefs.voiceSource)
    this.voiceSourceLabel.set(`麦克风：${formatVoiceSourceLabel(this.prefs.voiceSource)}`)
    this.voiceLanguage.set(this.prefs.voiceLanguage)
    this.voiceLanguageLabel.set(this.prefs.voiceLanguage.startsWith('en') ? '语言：English' : '语言：中文')
    this.autoSendVoice.set(this.prefs.autoSendVoice)
    this.autoSendLabel.set(this.prefs.autoSendVoice ? '说完直发：开' : '说完直发：草稿')
  }

  private async savePrefs(): Promise<void> {
    this.prefs.pairingCode = this.pairingCode.get().trim()
    try {
      await storage.set(KEY_ORCA_PREFS, JSON.stringify(this.prefs))
    } catch {
      // Best-effort persistence
    }
  }

  cycleVoiceSource(): void {
    const order: SpeechSource[] = ['default', 'glasses', 'phone']
    const idx = order.indexOf(this.prefs.voiceSource)
    this.prefs.voiceSource = order[(idx + 1) % order.length] ?? 'default'
    this.syncPreferenceLabels()
    void this.savePrefs()
    safeToast(`语音来源：${formatVoiceSourceLabel(this.prefs.voiceSource)}`)
  }

  toggleVoiceLanguage(): void {
    this.prefs.voiceLanguage = this.prefs.voiceLanguage === 'zh-CN' ? 'en-US' : 'zh-CN'
    this.syncPreferenceLabels()
    void this.savePrefs()
    safeToast(this.voiceLanguageLabel.get())
  }

  toggleAutoSendVoice(): void {
    this.prefs.autoSendVoice = !this.prefs.autoSendVoice
    this.syncPreferenceLabels()
    void this.savePrefs()
    safeToast(this.prefs.autoSendVoice ? '语音识别完成后自动发送' : '语音识别后先填入草稿确认')
  }

  // ---- Pairing & Connection ----

  async pasteAndConnect(): Promise<void> {
    try {
      const clipText = ((await clipboard.read()) ?? '').trim()
      if (!clipText) {
        this.statusText.set('剪贴板为空，请先复制电脑终端输出的 Orca wss:// 配对码')
        safeToast('剪贴板为空')
        return
      }
      const parsed = parseOrcaPairingCode(clipText)
      this.pairingCode.set(parsed.normalizedCode)
      await this.savePrefs()
      await this.connectAndRefresh()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.statusText.set(msg)
      safeToast(msg)
    }
  }

  async scanAndConnect(): Promise<void> {
    try {
      const caps = await scanner.capabilities()
      if (!caps.available) {
        this.statusText.set('当前设备暂不支持相机扫码，请使用「粘贴并连接」')
        safeToast('当前设备不支持扫码')
        return
      }
      const result = await scanner.scan({ formats: ['qrCode'] })
      if (!result || !result.text) {
        return
      }
      const parsed = parseOrcaPairingCode(result.text)
      this.pairingCode.set(parsed.normalizedCode)
      await this.savePrefs()
      await this.connectAndRefresh()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.statusText.set(`扫码配对失败：${msg}`)
      safeToast('扫码配对失败')
    }
  }

  async connectAndRefresh(): Promise<void> {
    try {
      const parsed = parseOrcaPairingCode(this.pairingCode.get())
      this.pairingCode.set(parsed.normalizedCode)
      await this.savePrefs()

      this.connectionBadge.set('连接中...')
      this.statusText.set('正在连接电脑 Orca 桥接服务...')
      this.refreshHudPresentation()

      await this.client.connect(parsed, stage => {
        this.statusText.set(stage)
      })

      this.connected.set(true)
      this.connectionBadge.set('已连接')
      await this.refreshTargets(true)
      safeToast('已连接 Orca')
    } catch (err) {
      this.connected.set(false)
      this.connectionBadge.set('连接失败')
      const msg = err instanceof Error ? err.message : String(err)
      this.statusText.set(msg)
      this.setHudText(`连接 Orca 失败\n\n${msg}`)
      safeToast(msg)
    }
  }

  async disconnect(): Promise<void> {
    await this.client.disconnect()
    this.connected.set(false)
    this.connectionBadge.set('未连接')
    this.statusText.set('已断开 Orca 连接')
    this.refreshHudPresentation()
  }

  async refreshTargets(silent = false): Promise<void> {
    if (!this.client.isConnected) {
      if (!silent) {
        safeToast('请先连接电脑 Orca')
      }
      return
    }
    try {
      const snap = await this.client.listTargets()
      this.hostSummary.set(snap.status.summary)
      this.targets.set(snap.targets)

      // Keep previous selection if still present, otherwise pick first
      const curId = this.selectedTargetId.get()
      const found = snap.targets.find(t => t.id === curId) ?? snap.targets[0] ?? null
      this.applySelectedTarget(found)

      if (snap.targets.length === 0) {
        const msg = `${snap.status.summary}\n当前未发现活动 Agent/Worktree，请先在 Orca 打开项目。`
        this.statusText.set(msg)
        this.setHudText(msg)
      } else {
        this.statusText.set(`${snap.status.summary} · 已加载 ${snap.targets.length} 个目标`)
        if (this.commandLogs.get().length === 0 && found) {
          this.setHudText(
            `已连接 ${snap.status.summary}\n当前目标：${found.label}\n类型：${targetKindBadge(found.kind)} (${found.state})\n\n点击下方「说话」即可用语音下发命令。`,
          )
        }
      }
      this.refreshHudPresentation()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.statusText.set(`刷新目标失败：${msg}`)
      if (!silent) safeToast('刷新 Orca 目标失败')
    }
  }

  selectTarget(target: OrcaTarget): void {
    this.applySelectedTarget(target)
    this.setHudText(
      `已切换目标：${target.label}\n类型：${targetKindBadge(target.kind)} · 状态：${target.state}\n工作区：${target.workspace || '默认'}\n\n按「说话」下发语音命令，或点「拉回复」查看当前对话。`,
    )
    safeToast(`已选：${target.label}`)
  }

  cycleTarget(delta = 1): void {
    const list = this.targets.get()
    if (list.length === 0) {
      if (this.client.isConnected) {
        void this.refreshTargets()
      } else {
        safeToast('未连接 Orca')
      }
      return
    }
    const curId = this.selectedTargetId.get()
    const idx = list.findIndex(t => t.id === curId)
    const nextIdx = (idx < 0 ? 0 : idx + delta + list.length) % list.length
    const next = list[nextIdx]
    if (next) {
      this.selectTarget(next)
    }
  }

  private getSelectedTarget(): OrcaTarget | null {
    const list = this.targets.get()
    const curId = this.selectedTargetId.get()
    return list.find(t => t.id === curId) ?? list[0] ?? null
  }

  private applySelectedTarget(target: OrcaTarget | null): void {
    if (!target) {
      this.selectedTargetId.set('')
      this.selectedTargetLabel.set('未选择目标')
      this.selectedTargetMeta.set('未发现可用的 Orca Agent / Worktree')
      this.refreshHudPresentation()
      return
    }
    this.selectedTargetId.set(target.id)
    this.selectedTargetLabel.set(target.label)
    const ws = target.workspace ? ` · ${target.workspace}` : ''
    this.selectedTargetMeta.set(`${targetKindBadge(target.kind)} · ${target.state}${ws}`)
    this.refreshHudPresentation()
  }

  // ---- Voice Recognition (RayNeo Host speechRecognition) ----

  private async probeSpeechCapabilities(): Promise<void> {
    try {
      const caps = await speechRecognition.capabilities()
      this.voiceAvailable.set(Boolean(caps.available))
      if (!caps.available) {
        this.statusText.set('宿主语音识别未配置（可在雷鸟 DevTool → 语音输入配置），手机端仍支持文字发送')
      }
    } catch {
      this.voiceAvailable.set(false)
    }
  }

  async toggleVoiceCommand(): Promise<void> {
    if (this.speechStartPending) return
    if (this.isRecording.get()) {
      await this.finishVoiceCommand()
    } else if (!this.isRecognizing.get()) {
      await this.startVoiceCommand()
    }
  }

  async startVoiceCommand(): Promise<void> {
    if (this.speechStartPending || this.isRecording.get() || this.isRecognizing.get()) {
      return
    }

    try {
      const caps = await speechRecognition.capabilities()
      this.voiceAvailable.set(Boolean(caps.available))
      if (!caps.available) {
        const hint = '语音识别不可用：请先在雷鸟 App → DevTool → 语音输入中配置语音服务；你也可直接在手机输入框发命令。'
        this.statusText.set(hint)
        this.setHudText(hint)
        safeToast('请先在 DevTool 配置语音输入')
        return
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.statusText.set(`查询语音能力失败：${msg}`)
      safeToast('无法启动语音识别')
      return
    }

    this.cleanupSpeechSubscriptions()
    this.segmentOrder.clear()
    this.segmentValues.clear()
    this.earlyResults.clear()
    this.activeSpeechSessionId = ''
    this.speechFinishing = false
    this.speechStartPending = true

    this.liveTranscript.set('')
    this.isRecording.set(true)
    this.isRecognizing.set(false)
    this.setHudText('🎤 正在聆听，请直接说出给 Orca 的命令...\n\n说完点「停止」即可发送。')
    this.refreshHudPresentation()

    // Subscribe BEFORE start() per RayNeo SDK contract
    this.offSpeechResult = speechRecognition.onResult(res => {
      this.handleSpeechResult(res)
    })
    this.offSpeechState = speechRecognition.onState(session => {
      this.handleSpeechState(session)
    })
    this.offSpeechError = speechRecognition.onError(err => {
      this.handleSpeechError(err)
    })

    try {
      const session = await speechRecognition.start({
        source: this.prefs.voiceSource,
        language: this.prefs.voiceLanguage,
      })
      this.activeSpeechSessionId = session.sessionId
      this.speechStartPending = false

      // Replay any events that arrived before start() resolved
      const buffered = this.earlyResults.get(session.sessionId)
      if (buffered) {
        this.earlyResults.delete(session.sessionId)
        for (const item of buffered) {
          this.applySpeechSegment(item)
        }
      }

      if (session.state === 'completed') {
        void this.finishVoiceCommand()
      } else {
        this.refreshHudPresentation()
      }
    } catch (err) {
      this.speechStartPending = false
      this.resetVoiceUi()
      const msg = err instanceof Error ? err.message : String(err)
      this.statusText.set(`启动语音识别失败：${msg}`)
      this.setHudText(`无法启动语音识别\n\n${msg}`)
      safeToast('语音启动失败')
    }
  }

  async finishVoiceCommand(): Promise<void> {
    const sid = this.activeSpeechSessionId
    if (!sid || this.speechFinishing) {
      if (!sid && !this.speechStartPending) {
        this.resetVoiceUi()
      }
      return
    }
    this.speechFinishing = true
    this.isRecording.set(false)
    this.isRecognizing.set(true)
    this.refreshHudPresentation()

    try {
      const finalRes = await speechRecognition.finish(sid)
      const spoken = (finalRes.text || this.liveTranscript.get()).trim()
      this.resetVoiceUi()

      if (!spoken) {
        this.statusText.set('未识别到有效语音，请重试')
        this.setHudText('未识别到语音内容，请靠近麦克风重试。')
        safeToast('未识别到语音')
        return
      }

      this.commandDraft.set(spoken)
      if (this.prefs.autoSendVoice && this.client.isConnected) {
        await this.sendCommandText(spoken, false)
      } else {
        const hint = this.client.isConnected
          ? `语音已识别（待确认）：\n「${spoken}」\n\n点「发送」下发给 ${this.selectedTargetLabel.get()}。`
          : `语音已识别：\n「${spoken}」\n\n当前未连接电脑 Orca，请先在手机端配对连接后再点「发送」。`
        this.statusText.set(`已识别：${spoken}`)
        this.setHudText(hint)
        safeToast('语音识别完成')
      }
    } catch (err) {
      const fallback = this.liveTranscript.get().trim()
      const msg = err instanceof Error ? err.message : String(err)
      this.resetVoiceUi()

      if (msg.includes('ASR_NO_SPEECH') && !fallback) {
        this.statusText.set('未检测到说话内容，请重试')
        this.setHudText('未检测到说话内容，请重试。')
        safeToast('未检测到说话')
        return
      }

      if (fallback) {
        this.commandDraft.set(fallback)
        if (this.prefs.autoSendVoice && this.client.isConnected) {
          await this.sendCommandText(fallback, false)
          return
        }
      }

      this.statusText.set(`语音识别结束异常：${msg}`)
      this.setHudText(`语音识别失败\n\n${msg}`)
      safeToast('语音识别失败')
    }
  }

  async cancelVoiceCommand(): Promise<void> {
    const sid = this.activeSpeechSessionId
    this.resetVoiceUi()
    if (sid) {
      try {
        await speechRecognition.cancel(sid)
      } catch {
        // Ignore cancel errors
      }
    }
    this.statusText.set('已取消本次语音输入')
    this.setHudText('已取消本次语音输入。\n\n随时点「说话」重新开始。')
  }

  private handleSpeechResult(res: SpeechResult): void {
    if (!this.activeSpeechSessionId) {
      const arr = this.earlyResults.get(res.sessionId) ?? []
      arr.push(res)
      this.earlyResults.set(res.sessionId, arr)
      return
    }
    if (res.sessionId !== this.activeSpeechSessionId) return
    this.applySpeechSegment(res)
  }

  private applySpeechSegment(res: SpeechResult): void {
    if (!this.segmentOrder.has(res.segmentId)) {
      this.segmentOrder.set(res.segmentId, this.segmentOrder.size)
    }
    const existing = this.segmentValues.get(res.segmentId)
    if (!existing || res.revision >= existing.revision) {
      this.segmentValues.set(res.segmentId, { revision: res.revision, text: res.text })
    }

    const ordered = Array.from(this.segmentOrder.entries())
      .sort((a, b) => a[1] - b[1])
      .map(([segId]) => this.segmentValues.get(segId)?.text ?? '')
      .filter(Boolean)
      .join('')
      .trim()

    if (ordered) {
      this.liveTranscript.set(ordered)
      this.setHudText(`🎤 正在识别：\n${ordered}`)
    }
  }

  private handleSpeechState(session: SpeechSession): void {
    if (this.activeSpeechSessionId && session.sessionId !== this.activeSpeechSessionId) {
      return
    }
    if (session.state === 'completed' && this.activeSpeechSessionId && !this.speechFinishing) {
      void this.finishVoiceCommand()
    } else if (session.state === 'cancelled') {
      this.resetVoiceUi()
    } else if (session.state === 'recognizing') {
      this.isRecording.set(false)
      this.isRecognizing.set(true)
      this.refreshHudPresentation()
    }
  }

  private handleSpeechError(err: SpeechError): void {
    if (this.activeSpeechSessionId && err.sessionId && err.sessionId !== this.activeSpeechSessionId) {
      return
    }
    this.resetVoiceUi()
    this.statusText.set(`语音识别出错 (${err.code}): ${err.message}`)
    this.setHudText(`语音识别出错 (${err.code})\n\n${err.message}`)
    safeToast(`语音出错: ${err.code}`)
  }

  private cleanupSpeechSubscriptions(): void {
    this.offSpeechResult?.()
    this.offSpeechState?.()
    this.offSpeechError?.()
    this.offSpeechResult = undefined
    this.offSpeechState = undefined
    this.offSpeechError = undefined
  }

  private resetVoiceUi(): void {
    this.cleanupSpeechSubscriptions()
    this.activeSpeechSessionId = ''
    this.speechStartPending = false
    this.speechFinishing = false
    this.isRecording.set(false)
    this.isRecognizing.set(false)
    this.refreshHudPresentation()
  }

  // ---- Command Dispatch & Replies ----

  async sendDraftCommand(steer = false): Promise<void> {
    const text = this.commandDraft.get().trim()
    if (!text) {
      safeToast('请先说话或输入指令内容')
      return
    }
    await this.sendCommandText(text, steer)
  }

  async sendCommandText(rawText: string, steer = false): Promise<void> {
    const text = rawText.trim()
    if (!text) return

    if (!this.client.isConnected) {
      this.statusText.set('尚未连接电脑 Orca，请先配对连接')
      this.setHudText(`待发送指令：「${text}」\n\n尚未连接电脑 Orca，请先在手机「Orca」页配对连接。`)
      safeToast('请先连接 Orca')
      return
    }

    const target = this.getSelectedTarget()
    this.isSending.set(true)
    this.statusText.set(`正在下发给 ${target?.label ?? 'Orca'}...`)
    this.setHudText(`> ${text}\n\n正在下发给 ${target?.label ?? 'Orca'}...`)
    this.refreshHudPresentation()

    try {
      const ack = await this.client.sendCommand({ text, target, steer })
      this.isSending.set(false)

      if (!ack.ok) {
        const errText = ack.error || '命令下发失败'
        this.statusText.set(errText)
        this.setHudText(`> ${text}\n\n下发失败：${errText}`)
        this.prependLog({
          id: `log_${Date.now()}`,
          timeText: formatClock(),
          targetLabel: ack.targetLabel,
          commandText: text,
          statusText: '失败',
          replyText: errText,
        })
        safeToast('下发失败')
        this.refreshHudPresentation()
        return
      }

      this.commandDraft.set('')
      this.statusText.set(ack.replyPreview || `已下发给 ${ack.targetLabel}`)
      this.setHudText(`> ${text}\n\n[${ack.targetLabel}]\n${ack.replyPreview || '已受理，等待执行...'}`)
      this.prependLog({
        id: ack.requestId || `log_${Date.now()}`,
        timeText: formatClock(),
        targetLabel: ack.targetLabel,
        commandText: text,
        statusText: ack.status === 'accepted' ? '执行中' : '已发送',
        replyText: ack.replyPreview || '已下发到 Orca',
      })
      safeToast(`已下发至 ${ack.targetLabel}`)
      this.refreshHudPresentation()
    } catch (err) {
      this.isSending.set(false)
      const msg = err instanceof Error ? err.message : String(err)
      this.statusText.set(msg)
      this.setHudText(`> ${text}\n\n发送异常：${msg}`)
      safeToast('发送命令失败')
      this.refreshHudPresentation()
    }
  }

  async pullLatestReply(): Promise<void> {
    if (!this.client.isConnected) {
      safeToast('请先连接 Orca')
      return
    }
    const target = this.getSelectedTarget()
    if (!target) {
      await this.refreshTargets()
      return
    }
    this.statusText.set(`正在读取 ${target.label} 最新回复...`)
    this.refreshHudPresentation()
    try {
      const res = await this.client.readReply(target)
      if (!res.ok) {
        const msg = res.error || '读取回复失败'
        this.statusText.set(msg)
        this.setHudText(`[${target.label}]\n${msg}`)
        safeToast(msg)
        return
      }
      const reply = res.reply || '暂无最新输出'
      this.statusText.set(`已刷新 ${target.label} 最新回复`)
      this.setHudText(`[${target.label} · 最新回复]\n${reply}`)
      safeToast('已刷新回复')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.statusText.set(`读取失败：${msg}`)
      safeToast('读取回复失败')
    }
  }

  showLogOnGlasses(item: OrcaCommandLogItem): void {
    this.glassesMode.set('orca')
    this.setHudText(`> ${item.commandText}\n\n[${item.targetLabel} · ${item.statusText}]\n${item.replyText}`)
    safeToast('已投送到眼镜')
  }

  private handleAsyncCommandResult(event: OrcaCommandResultEvent): void {
    const statusLabel = event.status === 'done' ? '已完成' : event.status === 'running' ? '运行中' : '提示'
    const currentLogs = this.commandLogs.get()
    const matchIdx = event.requestId ? currentLogs.findIndex(item => item.id === event.requestId) : -1
    if (matchIdx >= 0) {
      const updated = [...currentLogs]
      const prev = updated[matchIdx]!
      updated[matchIdx] = {
        ...prev,
        statusText: statusLabel,
        replyText: event.reply || prev.replyText,
      }
      this.commandLogs.set(updated)
    } else {
      this.prependLog({
        id: event.requestId || `log_${Date.now()}`,
        timeText: formatClock(),
        targetLabel: event.targetLabel,
        commandText: event.commandText,
        statusText: statusLabel,
        replyText: event.reply,
      })
    }

    this.statusText.set(`${event.targetLabel} ${statusLabel}`)
    if (!this.isRecording.get() && !this.isRecognizing.get()) {
      this.setHudText(`> ${event.commandText}\n\n[${event.targetLabel} · ${statusLabel}]\n${event.reply}`)
    }
    this.refreshHudPresentation()
  }

  private prependLog(item: OrcaCommandLogItem): void {
    const next = [item, ...this.commandLogs.get()].slice(0, MAX_LOG_ITEMS)
    this.commandLogs.set(next)
  }

  // ---- Glasses HUD Pagination & Formatting ----

  private setHudText(text: string): void {
    this.hudSourceText = text.trim() || '等待指令...'
    this.hudPages = paginateText(this.hudSourceText, 'small')
    this.hudPageIndex = 0
    this.applyHudPage()
  }

  nextHudPage(): void {
    if (this.hudPages.length <= 1) return
    this.hudPageIndex = (this.hudPageIndex + 1) % this.hudPages.length
    this.applyHudPage()
  }

  prevHudPage(): void {
    if (this.hudPages.length <= 1) return
    this.hudPageIndex = (this.hudPageIndex - 1 + this.hudPages.length) % this.hudPages.length
    this.applyHudPage()
  }

  private applyHudPage(): void {
    const page = this.hudPages[this.hudPageIndex]
    this.hudBodyText.set(page ? page.text : this.hudSourceText)
    this.refreshHudPresentation()
  }

  private refreshHudPresentation(): void {
    const targetName = this.connected.get() ? this.selectedTargetLabel.get() : '未连接'
    this.hudHeaderLeft.set(`Orca · ${targetName}`)

    const totalPages = Math.max(1, this.hudPages.length)
    const pageSuffix = totalPages > 1 ? ` · ${this.hudPageIndex + 1}/${totalPages}` : ''

    if (this.isRecording.get()) {
      this.hudHeaderRight.set('🎤 聆听中')
      this.hudProgressPercent.set(100)
      this.glassesVoiceBtnLabel.set('停止')
      this.glassesActionBtnLabel.set('取消')
      this.phoneVoiceBtnLabel.set('⏹ 停止录音并识别')
      return
    }

    if (this.isRecognizing.get()) {
      this.hudHeaderRight.set('识别中...')
      this.hudProgressPercent.set(66)
      this.glassesVoiceBtnLabel.set('识别中')
      this.glassesActionBtnLabel.set('取消')
      this.phoneVoiceBtnLabel.set('正在识别语音...')
      return
    }

    if (this.isSending.get()) {
      this.hudHeaderRight.set('下发中...')
      this.hudProgressPercent.set(50)
      this.glassesVoiceBtnLabel.set('说话')
      this.glassesActionBtnLabel.set('发送')
      this.phoneVoiceBtnLabel.set('🎤 按此开始语音下发命令')
      return
    }

    const badge = this.connected.get() ? '在线' : this.connectionBadge.get()
    this.hudHeaderRight.set(`${badge}${pageSuffix}`)
    const pct = totalPages > 1 ? Math.round(((this.hudPageIndex + 1) / totalPages) * 100) : this.connected.get() ? 100 : 0
    this.hudProgressPercent.set(pct)
    this.glassesVoiceBtnLabel.set('说话')
    this.glassesActionBtnLabel.set('发送')
    this.phoneVoiceBtnLabel.set('🎤 按此开始语音下发命令')
  }

  /** Glasses secondary action button: cancels active voice recording, or sends draft command. */
  async handleGlassesActionButton(): Promise<void> {
    if (this.isRecording.get() || this.isRecognizing.get()) {
      await this.cancelVoiceCommand()
      return
    }
    const draft = this.commandDraft.get().trim()
    if (draft) {
      await this.sendDraftCommand(false)
    } else {
      await this.pullLatestReply()
    }
  }

  dispose(): void {
    if (this.isRecording.get() || this.isRecognizing.get()) {
      void this.cancelVoiceCommand()
    }
    void this.client.disconnect()
  }
}

export const orcaStore = new OrcaStore()
