import { WebSocket, webSocketTrust } from 'rapp'

export interface OrcaPairingInfo {
  readonly url: string
  readonly certificateSha256: string
  readonly normalizedCode: string
}

export type OrcaTargetKind = 'chat_agent' | 'terminal_agent' | 'worktree' | 'terminal' | 'repo'

export interface OrcaTarget {
  readonly id: string
  readonly kind: OrcaTargetKind
  readonly label: string
  readonly workspace: string
  readonly provider: string
  readonly state: string
  readonly terminalHandle: string
}

export interface OrcaStatusInfo {
  readonly reachable: boolean
  readonly version: string
  readonly hostName: string
  readonly orcaBin: string
  readonly mock: boolean
  readonly summary: string
}

export interface OrcaTargetsSnapshot {
  readonly status: OrcaStatusInfo
  readonly targets: OrcaTarget[]
  readonly installedAgents: string[]
}

export interface OrcaCommandAck {
  readonly ok: boolean
  readonly requestId: string
  readonly targetId: string
  readonly targetLabel: string
  readonly commandText: string
  readonly status: string
  readonly replyPreview: string
  readonly error?: string
}

export interface OrcaCommandResultEvent {
  readonly ok: boolean
  readonly requestId: string
  readonly targetId: string
  readonly targetLabel: string
  readonly commandText: string
  readonly status: string
  readonly reply: string
}

const ORCA_PAIRING_RE = /(wss:\/\/[^\s#|]+)[#|]([0-9a-fA-F]{64})/

export function parseOrcaPairingCode(rawInput: string): OrcaPairingInfo {
  const trimmed = rawInput.trim()
  if (!trimmed) {
    throw new Error('请先复制或扫描电脑终端输出的 Orca wss:// 配对码')
  }

  const match = ORCA_PAIRING_RE.exec(trimmed)
  if (!match) {
    throw new Error('配对码格式无效，应为 wss://<电脑IP>:8444/orca#<64位指纹>')
  }

  const url = match[1].trim()
  const certificateSha256 = match[2].toLowerCase()
  return {
    url,
    certificateSha256,
    normalizedCode: `${url}#${certificateSha256}`,
  }
}

export function targetKindBadge(kind: OrcaTargetKind): string {
  switch (kind) {
    case 'chat_agent':
      return 'Chat Agent'
    case 'terminal_agent':
      return 'Term Agent'
    case 'worktree':
      return 'Worktree'
    case 'terminal':
      return 'Terminal'
    case 'repo':
      return 'Repo'
  }
}

function formatOrcaWssError(err: unknown, stage?: string): string {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : ''
  const msg = err instanceof Error ? err.message : String(err)
  const combined = `${code} ${msg}`
  const prefix = stage ? `[${stage}] ` : ''

  if (combined.includes('PERMISSION_DENIED')) {
    return `${prefix}已拒绝配对授权，请重新点击连接并在弹窗点「允许」`
  }
  if (combined.includes('TLS_ERROR') || combined.includes('CERT')) {
    return `${prefix}证书指纹不匹配，请重新复制电脑终端最新配对码`
  }
  if (combined.includes('UNSUPPORTED')) {
    return `${prefix}当前雷鸟宿主版本暂不支持自签名 WSS 配对`
  }
  if (combined.includes('ECONNREFUSED') || combined.includes('REFUSED')) {
    return `${prefix}连接被拒绝，请确认电脑端 python3 tools/orca_bridge.py 正在运行且在同一局域网/Tailscale`
  }
  if (combined.includes('TIMEOUT') || combined.includes('ETIMEDOUT')) {
    return `${prefix}连接超时，请检查电脑防火墙是否放行端口 8444 及局域网互通`
  }
  return code ? `${prefix}Orca 连接失败 (${code}): ${msg}` : `${prefix}Orca 连接失败: ${msg}`
}

interface PendingRequest {
  readonly id: number
  readonly resolve: (payload: Record<string, unknown>) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function parseStatusInfo(raw: unknown): OrcaStatusInfo {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    reachable: Boolean(obj.reachable),
    version: asString(obj.version),
    hostName: asString(obj.hostName),
    orcaBin: asString(obj.orcaBin),
    mock: Boolean(obj.mock),
    summary: asString(obj.summary, 'Orca 状态未知'),
  }
}

function normalizeTargetKind(raw: string): OrcaTargetKind {
  if (
    raw === 'chat_agent' ||
    raw === 'terminal_agent' ||
    raw === 'worktree' ||
    raw === 'terminal' ||
    raw === 'repo'
  ) {
    return raw
  }
  return 'chat_agent'
}

export class OrcaBridgeClient {
  private ws: WebSocket | null = null
  private pairing: OrcaPairingInfo | null = null
  private authorizedCode = ''
  private nextReqId = 1
  private readonly pending = new Map<number, PendingRequest>()

  private asyncResultListener: ((event: OrcaCommandResultEvent) => void) | null = null
  private disconnectListener: ((reason: string) => void) | null = null

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN
  }

  get currentUrl(): string {
    return this.pairing?.url ?? ''
  }

  onAsyncResult(listener: (event: OrcaCommandResultEvent) => void): void {
    this.asyncResultListener = listener
  }

  onDisconnect(listener: (reason: string) => void): void {
    this.disconnectListener = listener
  }

  async connect(pairing: OrcaPairingInfo, onStage?: (status: string) => void): Promise<void> {
    if (
      this.ws &&
      this.ws.readyState === WebSocket.OPEN &&
      this.pairing &&
      this.pairing.normalizedCode === pairing.normalizedCode
    ) {
      return
    }

    await this.disconnect()

    if (this.authorizedCode !== pairing.normalizedCode) {
      onStage?.('请在弹出的雷鸟配对确认框中点「允许」...')
      try {
        await webSocketTrust.authorize({
          url: pairing.url,
          certificateSha256: pairing.certificateSha256,
        })
        this.authorizedCode = pairing.normalizedCode
      } catch (err) {
        throw new Error(formatOrcaWssError(err, '配对授权'))
      }
    }

    onStage?.('授权通过，正在连接电脑 Orca 桥接服务...')
    const socket = new WebSocket(pairing.url)
    socket.binaryType = 'arraybuffer'
    this.ws = socket
    this.pairing = pairing

    await new Promise<void>((resolve, reject) => {
      let settled = false
      let sawError = false

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.authorizedCode = ''
        try {
          socket.close(1000, 'timeout')
        } catch {
          // Ignore close error
        }
        if (this.ws === socket) this.ws = null
        reject(new Error('[Orca握手] 连接超时（12秒），请确认电脑桥接服务运行中'))
      }, 12000)

      socket.onopen = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }

      socket.onmessage = event => {
        if (typeof event.data === 'string') {
          this.handleMessage(event.data)
        }
      }

      socket.onerror = () => {
        sawError = true
      }

      socket.onclose = event => {
        if (this.ws === socket) {
          this.ws = null
        }
        const detail = `code=${event.code} reason=${event.reason || 'none'} clean=${event.wasClean} err=${sawError}`
        if (!settled) {
          settled = true
          clearTimeout(timer)
          this.authorizedCode = ''
          reject(new Error(`[Orca握手] 连接关闭 (${detail})`))
          return
        }
        const errMsg = `Orca 连接已断开 (${detail})`
        this.failAllPending(new Error(errMsg))
        this.disconnectListener?.(errMsg)
      }
    })
  }

  async disconnect(): Promise<void> {
    this.failAllPending(new Error('Orca 连接已主动关闭'))
    const socket = this.ws
    this.ws = null
    if (socket) {
      socket.onopen = null
      socket.onmessage = null
      socket.onerror = null
      socket.onclose = null
      try {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close(1000, 'done')
        }
      } catch {
        // Ignore
      }
    }
  }

  async getStatus(): Promise<OrcaStatusInfo> {
    const resp = await this.sendRequest({ op: 'status' }, 12000)
    return parseStatusInfo(resp)
  }

  async listTargets(): Promise<OrcaTargetsSnapshot> {
    const resp = await this.sendRequest({ op: 'list_targets' }, 20000)
    const status = parseStatusInfo(resp.status)
    const rawTargets = Array.isArray(resp.targets) ? resp.targets : []
    const targets: OrcaTarget[] = []
    for (const item of rawTargets) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      const id = asString(obj.id)
      if (!id) continue
      targets.push({
        id,
        kind: normalizeTargetKind(asString(obj.kind, 'chat_agent')),
        label: asString(obj.label, id),
        workspace: asString(obj.workspace),
        provider: asString(obj.provider),
        state: asString(obj.state, 'ready'),
        terminalHandle: asString(obj.terminalHandle),
      })
    }
    const rawAgents = Array.isArray(resp.installedAgents) ? resp.installedAgents : []
    const installedAgents = rawAgents.filter((x): x is string => typeof x === 'string' && x.length > 0)
    return { status, targets, installedAgents }
  }

  async sendCommand(params: {
    text: string
    target?: OrcaTarget | null
    steer?: boolean
    agent?: string
  }): Promise<OrcaCommandAck> {
    const target = params.target
    const resp = await this.sendRequest(
      {
        op: 'send_command',
        text: params.text,
        targetId: target?.id ?? '',
        targetKind: target?.kind ?? 'auto',
        targetLabel: target?.label ?? '',
        terminalHandle: target?.terminalHandle ?? '',
        steer: Boolean(params.steer),
        agent: params.agent ?? target?.provider ?? '',
      },
      30000,
    )
    return {
      ok: resp.ok !== false,
      requestId: asString(resp.requestId),
      targetId: asString(resp.targetId),
      targetLabel: asString(resp.targetLabel, target?.label ?? 'Orca'),
      commandText: asString(resp.commandText, params.text),
      status: asString(resp.status, resp.ok === false ? 'error' : 'accepted'),
      replyPreview: asString(resp.replyPreview),
      error: typeof resp.error === 'string' ? resp.error : undefined,
    }
  }

  async readReply(target: OrcaTarget): Promise<{ ok: boolean; reply: string; error?: string }> {
    const resp = await this.sendRequest(
      {
        op: 'read_reply',
        targetId: target.id,
        targetKind: target.kind,
        terminalHandle: target.terminalHandle,
      },
      15000,
    )
    return {
      ok: resp.ok !== false,
      reply: asString(resp.reply),
      error: typeof resp.error === 'string' ? resp.error : undefined,
    }
  }

  private sendRequest(body: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const socket = this.ws
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('尚未连接到电脑 Orca 桥接服务，请先在手机「Orca」页配对连接'))
    }

    const reqId = this.nextReqId++
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(reqId)) {
          this.pending.delete(reqId)
          reject(new Error('Orca 请求超时，请确认电脑与 Orca 正常运行'))
        }
      }, timeoutMs)

      this.pending.set(reqId, { id: reqId, resolve, reject, timer })
      try {
        socket.send(JSON.stringify({ ...body, id: reqId }))
      } catch (err) {
        if (this.pending.has(reqId)) {
          clearTimeout(timer)
          this.pending.delete(reqId)
          reject(new Error(formatOrcaWssError(err, '发送请求')))
        }
      }
    })
  }

  private handleMessage(raw: string): void {
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(raw) as Record<string, unknown>
    } catch {
      return
    }

    const type = asString(payload.type)
    const id = typeof payload.id === 'number' ? payload.id : -1

    // Unsolicited async reply pushed when Orca agent completes its turn
    if (type === 'command_result' && id < 0) {
      this.asyncResultListener?.({
        ok: payload.ok !== false,
        requestId: asString(payload.requestId),
        targetId: asString(payload.targetId),
        targetLabel: asString(payload.targetLabel, 'Orca'),
        commandText: asString(payload.commandText),
        status: asString(payload.status, 'done'),
        reply: asString(payload.reply),
      })
      return
    }

    const req = this.pending.get(id)
    if (!req) return
    this.pending.delete(id)
    clearTimeout(req.timer)

    if (payload.ok === false && type === 'error') {
      req.reject(new Error(asString(payload.error, 'Orca 返回错误')))
      return
    }
    req.resolve(payload)
  }

  private failAllPending(err: Error): void {
    for (const req of this.pending.values()) {
      clearTimeout(req.timer)
      req.reject(err)
    }
    this.pending.clear()
  }
}
