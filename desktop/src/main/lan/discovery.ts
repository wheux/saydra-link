// 局域网同身份发现服务（UDP 48766）：
// 用于路由器 DHCP 变更电脑局域网 IP 后，已授权手机按既有证书指纹/电脑身份自动定位新地址并复用原授权。
import dgram from 'node:dgram'
import { hostname } from 'node:os'

export const LAN_DISCOVERY_PORT = 48766

export interface DiscoveryResponderOptions {
  port?: number
  getIdentity: () => {
    running: boolean
    serverId: string
    certFingerprint: string
    bindAddress: string
    wsPort: number
  }
}

export class LanDiscoveryResponder {
  private socket: dgram.Socket | null = null
  private readonly port: number

  constructor(private readonly opts: DiscoveryResponderOptions) {
    this.port = opts.port ?? LAN_DISCOVERY_PORT
  }

  async start(): Promise<void> {
    if (this.socket) return
    await new Promise<void>((resolve) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      sock.on('error', (err) => {
        console.warn('LAN discovery socket error:', err.message)
        try {
          sock.close()
        } catch {}
        if (this.socket === sock) this.socket = null
        resolve()
      })
      sock.on('message', (msg, rinfo) => {
        this.handleProbe(sock, msg, rinfo)
      })
      sock.bind(this.port, () => {
        this.socket = sock
        resolve()
      })
    })
  }

  async stop(): Promise<void> {
    const sock = this.socket
    this.socket = null
    if (!sock) return
    await new Promise<void>((resolve) => {
      try {
        sock.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  private handleProbe(sock: dgram.Socket, raw: Buffer, rinfo: dgram.RemoteInfo): void {
    const id = this.opts.getIdentity()
    if (!id.running || !id.bindAddress) return
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
    } catch {
      return
    }
    if (parsed.type !== 'saydra.discover') return
    const wantFp = typeof parsed.certFp === 'string' ? parsed.certFp.trim().toLowerCase() : ''
    const wantServerId = typeof parsed.serverId === 'string' ? parsed.serverId.trim() : ''

    // 仅当客户端持有与本机匹配的证书指纹或稳定 serverId 时才应答，避免对无关探测泄露信息
    const fpMatch = wantFp.length === 64 && wantFp === id.certFingerprint.toLowerCase()
    const idMatch = Boolean(wantServerId) && wantServerId === id.serverId
    if (!fpMatch && !idMatch) return

    const reply = Buffer.from(
      JSON.stringify({
        type: 'saydra.announce',
        serverId: id.serverId,
        certFp: id.certFingerprint,
        ip: id.bindAddress,
        port: id.wsPort,
        pcName: hostname()
      }),
      'utf8'
    )
    sock.send(reply, rinfo.port, rinfo.address, () => {})
  }
}
