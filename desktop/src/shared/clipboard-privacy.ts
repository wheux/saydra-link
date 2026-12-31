// 剪贴板敏感内容识别与系统敏感标记检测（纯函数，无 Electron 依赖，可直接单测）
// 注意：敏感内容识别采用本地启发式规则 + 银行卡 Luhn 校验，无法保证 100% 准确。

const SENSITIVE_SYSTEM_FORMATS = [
  'excludeclipboardcontentfrommonitorprocessing',
  'canincludeinclipboardhistory',
  'canuploadtocloudclipboard',
  'clipboard viewer ignore',
  'org.nspasteboard.concealedtype',
  'org.nspasteboard.transienttype'
]

const API_KEY_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'API Key (sk-)', re: /\bsk-(?:proj-|ant-|ws-|live-|test-)?[A-Za-z0-9_-]{16,}\b/ },
  { label: 'GitHub Token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub Fine-Grained Token', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: 'Google API Key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: '私钥片段', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { label: 'Bearer Token', re: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/i }
]

const VERIFICATION_CODE_RE = /(?:验证码|校验码|动态码|安全码|口令|verification\s*code|otp|passcode)[^0-9A-Za-z]{0,8}([0-9]{4,8})\b/i
const PURE_OTP_RE = /^\s*\d{6}\s*$/
const PASSWORD_HINT_RE = /(?:密码|口令|password|passwd|pwd|secret|token)\s*[:：=]\s*\S{4,}/i

export interface SensitiveCheckResult {
  sensitive: boolean
  reason?: string
}

/**
 * Luhn 算法校验银行卡号（13～19 位纯数字，忽略空格与连字符），降低普通长数字误报。
 */
export function isLikelyBankCard(text: string): boolean {
  const candidates = text.match(/(?:\d[\s-]?){13,19}/g)
  if (!candidates) return false
  for (const raw of candidates) {
    const digits = raw.replace(/[\s-]/g, '')
    if (digits.length < 13 || digits.length > 19) continue
    // 常见卡组织前缀（4 Visa / 5 Mastercard / 62 银联 / 3 Amex）
    if (!/^(?:4|5[1-5]|62|3[47]|6011|65)/.test(digits)) continue
    let sum = 0
    let dbl = false
    for (let i = digits.length - 1; i >= 0; i--) {
      let n = digits.charCodeAt(i) - 48
      if (dbl) {
        n *= 2
        if (n > 9) n -= 9
      }
      sum += n
      dbl = !dbl
    }
    if (sum % 10 === 0) return true
  }
  return false
}

/**
 * 检查系统剪贴板格式列表是否携带操作系统或密码管理器（如 1Password / Bitwarden / KeePass）声明的敏感标记。
 */
export function hasSystemSensitiveFormat(formats: readonly string[]): boolean {
  for (const f of formats) {
    const lower = f.toLowerCase()
    if (SENSITIVE_SYSTEM_FORMATS.some((tag) => lower.includes(tag))) return true
  }
  return false
}

/**
 * 对纯文本进行本地敏感内容检测（不上传任何第三方服务器）。
 */
export function detectSensitiveText(text: string, systemFormats: readonly string[] = []): SensitiveCheckResult {
  if (hasSystemSensitiveFormat(systemFormats)) {
    return { sensitive: true, reason: '系统/密码管理器标记为敏感剪贴板内容' }
  }
  const trimmed = text.trim()
  if (!trimmed) return { sensitive: false }

  for (const { label, re } of API_KEY_PATTERNS) {
    if (re.test(trimmed)) return { sensitive: true, reason: `疑似 ${label}` }
  }
  if (PASSWORD_HINT_RE.test(trimmed)) {
    return { sensitive: true, reason: '疑似密码或密钥赋值' }
  }
  if (VERIFICATION_CODE_RE.test(trimmed) || (trimmed.length === 6 && PURE_OTP_RE.test(trimmed))) {
    return { sensitive: true, reason: '疑似一次性验证码' }
  }
  if (isLikelyBankCard(trimmed)) {
    return { sensitive: true, reason: '疑似银行卡号' }
  }
  return { sensitive: false }
}

/**
 * 判断纯文本是否为链接（http/https）。
 */
export function isUrlText(text: string): boolean {
  const t = text.trim()
  return /^https?:\/\/[^\s]{3,}$/i.test(t) && !/\s/.test(t)
}
