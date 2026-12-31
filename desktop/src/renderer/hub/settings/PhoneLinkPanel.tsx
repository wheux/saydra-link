// 设置 → 音频 区域内的「手机互联（局域网）」状态、接收器开关、单网卡选择、配对管理与「电脑通用麦克风」虚拟音频端点配置
import { useEffect, useState } from 'preact/hooks'
import {
  PHONE_MIC_ID,
  type ActivePairingSession,
  type LanStatus,
  type VirtualAudioDeviceInfo
} from '../../../shared/lan-types'
import { Button, Icon, Switch } from '../ui'

const VB_CABLE_URL = 'https://vb-audio.com/Cable/'
const VIRTUAL_CABLE_RE = /(CABLE Input|CABLE Output|VB-Audio|Virtual Audio Cable|VoiceMeeter|BlackHole|Virtual Cable)/i

function formatTime(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function PhoneLinkPanel({
  selectedMicId,
  onSelectPhoneMic
}: {
  selectedMicId: string
  onSelectPhoneMic: () => void
}) {
  const [status, setStatus] = useState<LanStatus | null>(null)
  const [level, setLevel] = useState(0)
  const [pairing, setPairing] = useState<ActivePairingSession | null>(null)
  const [pairBaselineCount, setPairBaselineCount] = useState<number | null>(null)
  const [now, setNow] = useState(Date.now())
  const [busyToggle, setBusyToggle] = useState(false)
  const [busyBind, setBusyBind] = useState(false)
  const [busyPair, setBusyPair] = useState(false)
  const [busyUsb, setBusyUsb] = useState(false)
  const [copiedFw, setCopiedFw] = useState(false)
  const [audioOutputs, setAudioOutputs] = useState<VirtualAudioDeviceInfo[]>([])
  const [audioInputs, setAudioInputs] = useState<VirtualAudioDeviceInfo[]>([])
  const [err, setErr] = useState('')

  const refreshAudioEndpoints = async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return
    const list = await navigator.mediaDevices.enumerateDevices().catch(() => [])
    const mapped: VirtualAudioDeviceInfo[] = list
      .filter((d) => (d.kind === 'audiooutput' || d.kind === 'audioinput') && d.deviceId !== 'default' && d.deviceId !== 'communications')
      .map((d) => ({
        deviceId: d.deviceId,
        label: d.label || (d.kind === 'audiooutput' ? '未命名播放设备' : '未命名录音设备'),
        kind: d.kind as 'audiooutput' | 'audioinput',
        isVirtualCable: VIRTUAL_CABLE_RE.test(d.label || '')
      }))
    setAudioOutputs(mapped.filter((d) => d.kind === 'audiooutput'))
    setAudioInputs(mapped.filter((d) => d.kind === 'audioinput'))
    window.rea.sendVmicDevices(mapped)
  }

  useEffect(() => {
    void window.rea.lanGetStatus().then((s) => s && setStatus(s))
    void refreshAudioEndpoints()
    window.rea.onLanStatus((s) => {
      setStatus(s)
      if (!s.running) {
        setPairing(null)
        setPairBaselineCount(null)
      }
    })
    window.rea.onLanAudioLevel(setLevel)
  }, [])

  // 仅当新设备实际完成配对（设备数量增加）时才自动收起二维码，避免已连着旧手机时点「配对新手机」被立即关掉
  useEffect(() => {
    if (pairing && pairBaselineCount !== null && status && status.devices.length > pairBaselineCount) {
      setPairing(null)
      setPairBaselineCount(null)
    }
  }, [pairing, pairBaselineCount, status])

  useEffect(() => {
    if (!pairing) return
    const id = setInterval(() => {
      const t = Date.now()
      setNow(t)
      if (t >= pairing.expiresAt) setPairing(null)
    }, 500)
    return () => clearInterval(id)
  }, [pairing])

  const toggleReceiver = async (next: boolean) => {
    setBusyToggle(true)
    setErr('')
    try {
      if (!next) setPairing(null)
      const updated = await window.rea.lanSetEnabled(next)
      setStatus(updated)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyToggle(false)
    }
  }

  const changeInterface = async (ip: string) => {
    setBusyBind(true)
    setErr('')
    setPairing(null)
    try {
      const updated = await window.rea.lanSetBindAddress(ip)
      setStatus(updated)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyBind(false)
    }
  }

  const refreshInterfaces = async () => {
    setErr('')
    try {
      const updated = await window.rea.lanRefreshInterfaces()
      setStatus(updated)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    }
  }

  const startPairing = async () => {
    setBusyPair(true)
    setErr('')
    try {
      const baseCount = status?.devices.length ?? 0
      const session = await window.rea.lanCreatePairing()
      setPairBaselineCount(baseCount)
      setPairing(session)
      setNow(Date.now())
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyPair(false)
    }
  }

  const cancelPairing = async () => {
    setPairing(null)
    setPairBaselineCount(null)
    await window.rea.lanCancelPairing()
  }

  const revoke = async (id: string) => {
    await window.rea.lanRevokeDevice(id)
  }

  const makePrimary = async (id: string) => {
    setErr('')
    try { setStatus(await window.rea.lanSetPrimaryDevice(id)) }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
  }

  const refreshUsb = async () => {
    setBusyUsb(true)
    setErr('')
    try {
      await window.rea.lanUsbRefresh()
      const s = await window.rea.lanGetStatus()
      if (s) setStatus(s)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyUsb(false)
    }
  }

  const toggleUsbReverse = async (enable: boolean) => {
    setBusyUsb(true)
    setErr('')
    try {
      if (enable) await window.rea.lanUsbEnableReverse()
      else await window.rea.lanUsbDisableReverse()
      const s = await window.rea.lanGetStatus()
      if (s) setStatus(s)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyUsb(false)
    }
  }

  const copyFirewall = async () => {
    if (!status) return
    await window.rea.copyText(status.firewallCommand)
    setCopiedFw(true)
    setTimeout(() => setCopiedFw(false), 1800)
  }

  const selectVmicSink = async (deviceId: string) => {
    const picked = audioOutputs.find((d) => d.deviceId === deviceId)
    const updated = await window.rea.vmicSetSink(deviceId, picked?.label ?? '')
    if (updated) setStatus(updated)
  }

  const toggleVmicMute = async (muted: boolean) => {
    const updated = await window.rea.vmicSetMuted(muted)
    if (updated) setStatus(updated)
  }

  const running = Boolean(status?.running)
  const connected = status?.connectedDevice ?? null
  const onlineCount = status?.connectedDevices?.length ?? (connected ? 1 : 0)
  const isPhoneMic = selectedMicId === PHONE_MIC_ID
  const vmic = status?.virtualMic
  const usb = status?.usb
  const modeLabel =
    connected?.mode === 'text'
      ? '传文字模式'
      : connected?.mode === 'system_mic'
        ? '电脑通用麦克风模式'
        : connected?.mode === 'transfer'
          ? '互传 / 拍题模式'
          : 'Saydra 听写模式'

  const sourceLabel = !running
    ? '接收器已停止，当前未监听任何局域网端口'
    : status?.activeSource === 'phone-system-mic'
      ? '正在输出：电脑通用麦克风（供其他 Windows 程序使用，不触发 Saydra 识别与粘贴）'
      : status?.activeSource === 'phone-audio'
        ? '正在接收：手机音频（Saydra 听写）'
        : status?.activeSource === 'phone-text'
          ? '正在接收：手机文字'
          : status?.lastActivity
            ? `最近活动：${
                status.lastActivity.kind === 'phone-system-mic'
                  ? '电脑通用麦克风'
                  : status.lastActivity.kind === 'phone-audio'
                    ? '手机音频'
                    : '手机文字'
              }（${status.lastActivity.preview}）`
            : '空闲，等待手机发送音频或文字'

  const remainSec = pairing ? Math.max(0, Math.ceil((pairing.expiresAt - now) / 1000)) : 0
  const detectedCableIn =
    vmic?.pairedInputLabel ||
    audioInputs.find((d) => /CABLE Output/i.test(d.label))?.label ||
    audioInputs.find((d) => d.isVirtualCable)?.label ||
    ''

  return (
    <div class="phone-panel">
      <div class="phone-head">
        <div class="phone-status-line">
          <span class={`phone-dot${connected ? ' on' : running ? ' ready' : ''}`} />
          <div class="phone-status-text">
            <b>
              {!running
                ? '局域网 / USB 接收器：已停止'
                : connected
                  ? onlineCount > 1
                    ? `已同时在线 ${onlineCount} 台设备 · 主麦克风：${connected.name}（${modeLabel}）`
                    : `已连接：${connected.name}（${modeLabel}${connected.transport === 'usb' ? ' · USB 有线直连' : ''}）`
                  : '局域网 / USB 接收器：监听中 · 等待手机或平板连接'}
            </b>
            <small>{sourceLabel}</small>
          </div>
        </div>
        <div class="phone-actions">
          <Switch
            label="开启局域网接收器"
            checked={running}
            disabled={busyToggle}
            onChange={(v) => void toggleReceiver(v)}
          />
        </div>
      </div>

      {/* 选定单一本地网络接口（绝不监听 0.0.0.0） */}
      {status && (
        <div class="phone-iface-row">
          <label class="phone-iface-label">
            <span>监听网络接口</span>
            <select
              class="field select phone-iface-select"
              value={status.bindAddress}
              disabled={busyBind || busyToggle}
              onChange={(e) => void changeInterface(e.currentTarget.value)}
            >
              {status.interfaces.map((iface) => (
                <option key={iface.ip} value={iface.ip}>
                  {iface.name} ({iface.ip})
                  {iface.isUsbTethering
                    ? ' · USB 有线共享网络'
                    : iface.isOverlayVpn
                      ? ' · 异地组网 (免 AP 隔离)'
                      : iface.recommended
                        ? ' · 推荐'
                        : iface.isVirtual
                          ? ' · 虚拟网卡'
                          : ''}
                </option>
              ))}
            </select>
          </label>
          <Button variant="outline" size="sm" onClick={() => void refreshInterfaces()}>
            刷新网卡
          </Button>
          {!isPhoneMic && (
            <Button variant="outline" size="sm" onClick={onSelectPhoneMic}>
              设为手机麦克风
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            loading={busyPair}
            disabled={!running || busyToggle || busyBind}
            onClick={() => void startPairing()}
          >
            {pairing ? '刷新配对码' : '配对新手机'}
          </Button>
        </div>
      )}

      {status && (
        <div class="phone-meta">
          <span>
            监听状态：
            {running ? (
              <code>
                {status.bindAddress}:{status.port}（仅选定接口 · TLS 1.3）
              </code>
            ) : (
              <code>未监听（端口已关闭）</code>
            )}
          </span>
          <span>
            证书校验短码：<code>{status.certShortCode}</code>
          </span>
          {running && (status.activeSource === 'phone-audio' || status.activeSource === 'phone-system-mic') && (
            <span class="mic-level inline-level" aria-label="手机收音音量">
              {Array.from({ length: 8 }, (_, i) => (
                <i key={i} class={level * 8 > i ? 'lit' : ''} />
              ))}
            </span>
          )}
        </div>
      )}

      {err && <p class="field-error">{err}</p>}
      {status?.error && <p class="field-error">{status.error}</p>}

      {running && pairing && (
        <div class="pair-box">
          <img class="pair-qr" src={pairing.qrDataUrl} alt="手机配对二维码" />
          <div class="pair-info">
            <div class="pair-title">
              <span>用手机 Saydra Link 扫码，或手动输入下方信息</span>
              <span class="pair-timer">剩余 {remainSec}s</span>
            </div>
            <div class="pair-code">
              {pairing.code.slice(0, 3)} {pairing.code.slice(3)}
            </div>
            <div class="pair-kv">
              <span>
                监听地址：{pairing.ips[0]}:{pairing.port}（{status?.bindInterfaceName}）
              </span>
              <span>证书短码：{pairing.certShortCode}</span>
              <span>一次性有效 · 连续输错 5 次自动作废 · 三模式共用一次配对</span>
            </div>
            <div class="pair-foot">
              <Button variant="outline" size="sm" onClick={() => void startPairing()}>
                刷新
              </Button>
              <Button variant="outline" size="sm" onClick={() => void cancelPairing()}>
                取消配对
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* 电脑通用麦克风（Windows 系统麦克风 · 虚拟音频线路由） */}
      <div class="vmic-box">
        <div class="vmic-head">
          <div>
            <b>电脑通用麦克风（供游戏 / Discord / 会议 / 录音软件使用）</b>
            <small>
              {vmic?.streaming
                ? `运行中（${(vmic.sampleRate ?? 16000) / 1000}kHz ${vmic.encoding === 'ima_adpcm' ? 'ADPCM 低带宽抗抖动' : 'PCM'}${
                    vmic.dsp?.aec || vmic.dsp?.ns ? ' · 硬件降噪/消回声已开启' : ''
                  } · 缓冲 ${vmic.bufferMs}ms · 欠载 ${vmic.underruns} · 溢出 ${vmic.overruns}）`
                : '待机静音 · 支持 16kHz 标准与 48kHz 高清宽频，绝不修改 Windows 默认播放或录音设备'}
            </small>
          </div>
          <div class="phone-actions">
            <Button variant="outline" size="sm" onClick={() => void refreshAudioEndpoints()}>
              刷新端点
            </Button>
            <Button variant="outline" size="sm" onClick={() => void window.rea.vmicOpenSoundSettings()}>
              声音设置
            </Button>
          </div>
        </div>

        <div class="phone-iface-row">
          <label class="phone-iface-label">
            <span>写入端点（虚拟播放端）</span>
            <select
              class="field select phone-iface-select"
              value={vmic?.sinkDeviceId ?? ''}
              onChange={(e) => void selectVmicSink(e.currentTarget.value)}
            >
              <option value="">-- 请选择虚拟播放端（如 CABLE Input） --</option>
              {audioOutputs.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label}
                  {d.isVirtualCable ? ' · 推荐虚拟音频线' : '（普通输出设备，不建议选耳机防回声）'}
                </option>
              ))}
            </select>
          </label>
          <label class="vmic-mute-toggle">
            <span>{vmic?.muted ? '已静音' : '静音'}</span>
            <Switch
              label="通用麦静音"
              checked={Boolean(vmic?.muted)}
              onChange={(v) => void toggleVmicMute(v)}
            />
          </label>
        </div>

        <div class="vmic-endpoints">
          <span>
            Saydra Link 输出端：<code>{vmic?.sinkLabel || '未选择'}</code>
          </span>
          <span>
            游戏 / 会议软件内应选录音端：<code>{detectedCableIn || '未检测到虚拟录音端（如 CABLE Output）'}</code>
          </span>
        </div>

        {vmic?.error && <p class="field-error">{vmic.error}</p>}

        {!vmic?.virtualCableDetected && (
          <div class="vmic-guide">
            <span>
              未检测到已安装的虚拟音频线。推荐使用官方数字签名版 <b>VB-CABLE</b>（VB-Audio 捐赠软件，Saydra Link 不私自打包驱动；安装后点「刷新端点」即可识别，卸载使用官方安装包即可完整移除）：
            </span>
            <button type="button" class="link-btn" onClick={() => void window.rea.openExternal(VB_CABLE_URL)}>
              打开 VB-CABLE 官方下载页 ↗
            </button>
          </div>
        )}
      </div>

      {/* v0.6.0 USB 有线直连模式（破除校园网 AP 隔离与 Wi-Fi 抖动） */}
      {status && (
        <div class="vmic-box">
          <div class="vmic-head">
            <div>
              <b>USB 有线直连模式（0 丢包 · 破除校园网/企业网 AP 隔离）</b>
              <small>
                {usb?.reverseActive
                  ? `ADB 有线隧道已激活（手机端直连 127.0.0.1:${status.port} 即可 <2ms 满速通信）`
                  : status.loopbackListening
                    ? `回环伴生端口 127.0.0.1:${status.port} 已就绪：插数据线可开启「手机 USB 网络共享」自动识别网卡，或一键建立 ADB 有线隧道`
                    : '开启接收器后，支持通过 USB 数据线免 Wi-Fi 直连'}
              </small>
            </div>
            <div class="phone-actions">
              <Button variant="outline" size="sm" loading={busyUsb} onClick={() => void refreshUsb()}>
                检测 USB 手机
              </Button>
              {usb?.reverseActive ? (
                <Button variant="outline" size="sm" loading={busyUsb} onClick={() => void toggleUsbReverse(false)}>
                  关闭 ADB 隧道
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  loading={busyUsb}
                  disabled={!running}
                  onClick={() => void toggleUsbReverse(true)}
                >
                  一键开启 ADB 有线直连
                </Button>
              )}
            </div>
          </div>
          {usb && usb.devices.length > 0 && (
            <div class="vmic-endpoints">
              <span>
                已识别 USB 设备：
                <code>
                  {usb.devices.map((d) => `${d.model || d.serial} (${d.state})`).join('、')}
                </code>
              </span>
            </div>
          )}
          {usb?.error && <p class="field-error">{usb.error}</p>}
        </div>
      )}

      {status && status.devices.length > 0 && (
        <div class="device-list">
          <div class="device-list-title">
            主麦克风 · 手机与平板可同时在线，切换后请在新设备上点「开始供音」
          </div>
          {status.devices.map((d) => (
            <div class="device-row" key={d.id}>
              <div class="device-info">
                <span class="device-name">
                  <span class={`phone-dot small${d.connected ? ' on' : ''}`} />
                  {d.name}
                  {d.androidVersion && <small>Android {d.androidVersion}</small>}
                  {d.connected && d.isPrimary && <small> · 主麦克风</small>}
                  {d.connected && d.transport === 'usb' && <small> · USB 有线</small>}
                </span>
                <small>
                  配对于 {formatTime(d.pairedAt)} · {d.connected ? '当前在线' : `上次连接 ${formatTime(d.lastSeenAt)}`}
                </small>
              </div>
              <div class="phone-actions">
                {d.connected && !d.isPrimary && (
                  <Button variant="outline" size="sm" onClick={() => void makePrimary(d.id)}>
                    切换到这台设备
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={() => void revoke(d.id)}>
                  撤销授权
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {status && (
        <div class="phone-hint">
          <Icon name="info" size={14} />
          <span>仅在开启接收器后监听选定接口；如手机连不上请放行专用网络端口 {status.port}/TCP（及 UDP 48766 同身份发现）。</span>
          <button type="button" class="link-btn" onClick={() => void copyFirewall()}>
            {copiedFw ? '✓ 已复制放行命令' : '复制放行命令'}
          </button>
        </div>
      )}
    </div>
  )
}
