import { files, WebSocketClient, webSocketTrust, type FileHandle } from 'rapp'
import { detectFormat } from './ebookParser'
import { type LocalDirEntry, type LocalDownloadResult } from './legadoClient'

export interface WssPairingInfo {
  readonly url: string
  readonly certificateSha256: string
  readonly normalizedCode: string
}

const SUPPORTED_EXT_RE = /\.(epub|txt|docx|md|markdown|html|htm|xhtml|fb2|zip)$/i
const PAIRING_RE = /(wss:\/\/[^\s#|]+)[#|]([0-9a-fA-F]{64})/

/**
 * Parse a GlassRead Termux WSS pairing string such as:
 *   wss://127.0.0.1:8443/books#<64-hex-sha256>
 * Also tolerates multi-line terminal output pasted directly from Termux.
 */
export function parseWssPairingCode(rawInput: string): WssPairingInfo {
  const trimmed = rawInput.trim()
  if (!trimmed) {
    throw new Error('请先复制 Termux 终端里的 wss:// 配对码')
  }

  const match = PAIRING_RE.exec(trimmed)
  if (!match) {
    throw new Error('配对码格式无效，应为 wss://127.0.0.1:8443/books#<64位指纹>')
  }

  const url = match[1].trim()
  const certificateSha256 = match[2].toLowerCase()
  return {
    url,
    certificateSha256,
    normalizedCode: `${url}#${certificateSha256}`,
  }
}

function formatWssError(err: unknown, stage?: string): string {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : ''
  const msg = err instanceof Error ? err.message : String(err)
  const combined = `${code} ${msg}`
  const prefix = stage ? `[${stage}] ` : ''

  if (combined.includes('PERMISSION_DENIED')) {
    return `${prefix}已拒绝配对授权，请重新点击连接并在弹窗中点允许`
  }
  if (combined.includes('TLS_ERROR') || combined.includes('CERT')) {
    return `${prefix}证书指纹不匹配，请重新复制 Termux 最新配对码`
  }
  if (combined.includes('UNSUPPORTED')) {
    return `${prefix}当前宿主版本暂不支持自签名 WSS 配对`
  }
  if (combined.includes('ECONNREFUSED') || combined.includes('REFUSED')) {
    return `${prefix}未连接到 Termux 书库服务，请确认 python readera_bridge.py 正在运行`
  }
  if (combined.includes('TIMEOUT') || combined.includes('ETIMEDOUT')) {
    return `${prefix}连接超时：请确认 Termux 处于运行状态`
  }
  return code ? `${prefix}WSS 失败 (${code}): ${msg}` : `${prefix}WSS 失败: ${msg}`
}

interface PendingListRequest {
  readonly id: number
  readonly resolve: (entries: LocalDirEntry[]) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface ActiveDownloadRequest {
  readonly id: number
  readonly targetPath: string
  readonly fh: FileHandle
  fileName: string
  totalBytes: number
  receivedBytes: number
  writeChain: Promise<void>
  readonly onProgress?: (received: number, total: number) => void
  readonly resolve: (result: LocalDownloadResult) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export class WssBridgeSession {
  private ws: WebSocketClient | null = null
  private offMessage: (() => void) | undefined
  private offError: (() => void) | undefined
  private offClose: (() => void) | undefined
  private pairing: WssPairingInfo | null = null
  private authorizedCode = ''
  private nextReqId = 1

  private pendingList: PendingListRequest | null = null
  private activeDownload: ActiveDownloadRequest | null = null

  get isConnected(): boolean {
    return this.ws !== null && this.ws.state === 'open'
  }

  get currentUrl(): string {
    return this.pairing?.url ?? ''
  }

  async connect(pairing: WssPairingInfo, onStage?: (status: string) => void): Promise<void> {
    if (
      this.ws &&
      this.ws.state === 'open' &&
      this.pairing &&
      this.pairing.normalizedCode === pairing.normalizedCode
    ) {
      return
    }

    await this.disconnect()

    // Step 1: Authorize self-signed endpoint + fingerprint cleanly before opening socket
    if (this.authorizedCode !== pairing.normalizedCode) {
      onStage?.('请在弹出的雷鸟配对确认框中点「允许」...')
      try {
        await webSocketTrust.authorize({
          url: pairing.url,
          certificateSha256: pairing.certificateSha256,
        })
        this.authorizedCode = pairing.normalizedCode
      } catch (err) {
        throw new Error(formatWssError(err, '配对授权'))
      }
    }

    // Step 2: Open WebSocket to the newly authorized endpoint
    onStage?.('配对授权成功，正在握手连接 Termux 书库...')
    const client = new WebSocketClient()
    this.ws = client
    this.pairing = pairing

    this.offMessage = client.onMessage(msg => {
      this.handleMessage(msg)
    })
    this.offError = client.onError(err => {
      this.failInFlight(new Error(formatWssError(err, '连接通道')))
    })
    this.offClose = client.onClose(evt => {
      if (this.ws === client) {
        this.ws = null
      }
      this.failInFlight(new Error(`书库加密连接已断开（${evt.reason || 'closed'}），请重新连接`))
    })

    try {
      await client.connect({
        url: pairing.url,
        connectTimeoutMs: 15000,
      })
    } catch (err) {
      this.authorizedCode = ''
      await this.disconnect()
      throw new Error(formatWssError(err, '加密握手'))
    }
  }

  async disconnect(): Promise<void> {
    this.failInFlight(new Error('连接已关闭'))
    this.offMessage?.()
    this.offError?.()
    this.offClose?.()
    this.offMessage = undefined
    this.offError = undefined
    this.offClose = undefined
    const client = this.ws
    this.ws = null
    if (client) {
      try {
        await client.close({ code: 1000, reason: 'done' })
      } catch {
        // Ignore close error
      }
    }
  }

  async listDirectory(subPath = '/'): Promise<LocalDirEntry[]> {
    const client = this.ws
    if (!client || client.state !== 'open') {
      throw new Error('尚未连接到 Termux 加密书库，请先粘贴配对码并连接')
    }
    if (this.pendingList) {
      clearTimeout(this.pendingList.timer)
      this.pendingList.reject(new Error('已发起新的目录扫描'))
      this.pendingList = null
    }

    const reqId = this.nextReqId++
    return new Promise<LocalDirEntry[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingList?.id === reqId) {
          this.pendingList = null
          reject(new Error('扫描书库目录超时，请确认 Termux 服务仍在运行'))
        }
      }, 12000)

      this.pendingList = { id: reqId, resolve, reject, timer }
      void client
        .send(JSON.stringify({ op: 'list', id: reqId, path: subPath }))
        .catch(err => {
          if (this.pendingList?.id === reqId) {
            clearTimeout(timer)
            this.pendingList = null
            reject(new Error(formatWssError(err)))
          }
        })
    })
  }

  async downloadBook(
    virtualPath: string,
    onProgress?: (received: number, total: number) => void,
  ): Promise<LocalDownloadResult> {
    const client = this.ws
    if (!client || client.state !== 'open') {
      throw new Error('尚未连接到 Termux 加密书库，请先连接')
    }
    if (this.activeDownload) {
      throw new Error('正在下载另一本书，请稍候完成')
    }

    const rawName = decodeSafe(virtualPath.split('/').pop() || 'ebook.txt')
    const format = detectFormat(rawName)
    const safeExt = format === 'txt' && rawName.toLowerCase().endsWith('.txt') ? 'txt' : format
    const targetPath = `books/wss_${Date.now()}.${safeExt}`

    await files.promises.mkdir('books', { recursive: true })
    const fh = await files.promises.open(targetPath, 'w')

    const reqId = this.nextReqId++
    return new Promise<LocalDownloadResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        void this.abortActiveDownload(new Error('下载超时，请确认 Termux 保持在前台或未被系统休眠'))
      }, 120000)

      this.activeDownload = {
        id: reqId,
        targetPath,
        fh,
        fileName: rawName,
        totalBytes: 0,
        receivedBytes: 0,
        writeChain: Promise.resolve(),
        onProgress,
        resolve,
        reject,
        timer,
      }

      void client
        .send(JSON.stringify({ op: 'get', id: reqId, path: virtualPath }))
        .catch(err => {
          void this.abortActiveDownload(new Error(formatWssError(err)))
        })
    })
  }

  private handleMessage(message: string | Uint8Array): void {
    if (message instanceof Uint8Array) {
      const dl = this.activeDownload
      if (!dl) return
      const chunk = message
      const writeOffset = dl.receivedBytes
      dl.receivedBytes += chunk.byteLength
      dl.onProgress?.(dl.receivedBytes, dl.totalBytes)
      dl.writeChain = dl.writeChain.then(async () => {
        await dl.fh.write(chunk, 0, chunk.byteLength, writeOffset)
      })
      return
    }

    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(message) as Record<string, unknown>
    } catch {
      return
    }

    const id = typeof payload.id === 'number' ? payload.id : -1
    const type = typeof payload.type === 'string' ? payload.type : ''
    const ok = payload.ok !== false

    if (this.pendingList && this.pendingList.id === id) {
      const req = this.pendingList
      this.pendingList = null
      clearTimeout(req.timer)
      if (!ok) {
        req.reject(new Error(typeof payload.error === 'string' ? payload.error : '读取目录失败'))
        return
      }
      const rawItems = Array.isArray(payload.items) ? payload.items : []
      const entries: LocalDirEntry[] = []
      for (const raw of rawItems) {
        if (!raw || typeof raw !== 'object') continue
        const obj = raw as Record<string, unknown>
        const name = typeof obj.name === 'string' ? obj.name : ''
        const path = typeof obj.path === 'string' ? obj.path : ''
        const isDir = Boolean(obj.isDir)
        if (!name || !path) continue
        if (!isDir && !SUPPORTED_EXT_RE.test(name)) continue
        entries.push({
          name: isDir && !name.endsWith('/') ? `${name}/` : name,
          path,
          isDir,
          format: isDir ? undefined : detectFormat(name),
          sizeBytes: typeof obj.sizeBytes === 'number' ? obj.sizeBytes : undefined,
        })
      }
      req.resolve(entries)
      return
    }

    if (this.activeDownload && this.activeDownload.id === id) {
      const dl = this.activeDownload
      if (!ok || type === 'error') {
        const msg = typeof payload.error === 'string' ? payload.error : '下载文件失败'
        void this.abortActiveDownload(new Error(msg))
        return
      }
      if (type === 'start') {
        if (typeof payload.fileName === 'string' && payload.fileName) {
          dl.fileName = payload.fileName
        }
        if (typeof payload.sizeBytes === 'number' && payload.sizeBytes >= 0) {
          dl.totalBytes = payload.sizeBytes
        }
        dl.onProgress?.(0, dl.totalBytes)
        return
      }
      if (type === 'end') {
        this.activeDownload = null
        clearTimeout(dl.timer)
        void dl.writeChain
          .then(async () => {
            await dl.fh.close()
            const format = detectFormat(dl.fileName)
            dl.resolve({
              filePath: dl.targetPath,
              fileName: dl.fileName,
              format,
              sizeBytes: dl.receivedBytes,
            })
          })
          .catch(async err => {
            await this.cleanupFile(dl.fh, dl.targetPath)
            dl.reject(err instanceof Error ? err : new Error(String(err)))
          })
      }
    }
  }

  private async abortActiveDownload(err: Error): Promise<void> {
    const dl = this.activeDownload
    if (!dl) return
    this.activeDownload = null
    clearTimeout(dl.timer)
    try {
      await dl.writeChain
    } catch {
      // Ignore pending write error during abort
    }
    await this.cleanupFile(dl.fh, dl.targetPath)
    dl.reject(err)
  }

  private async cleanupFile(fh: FileHandle, path: string): Promise<void> {
    try {
      await fh.close()
    } catch {
      // Ignore close error
    }
    try {
      await files.promises.unlink(path)
    } catch {
      // Ignore unlink error
    }
  }

  private failInFlight(err: Error): void {
    if (this.pendingList) {
      const req = this.pendingList
      this.pendingList = null
      clearTimeout(req.timer)
      req.reject(err)
    }
    if (this.activeDownload) {
      void this.abortActiveDownload(err)
    }
  }
}

function decodeSafe(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}
