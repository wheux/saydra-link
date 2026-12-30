// 局域网 TLS 1.3 服务器自签名证书管理（基于成熟库 node-forge，支持指纹钉扎）
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import forge from 'node-forge'

export interface ServerCertBundle {
  serverId: string // 持久稳定的电脑身份 UUID（与证书同生命周期，绝不随重连改变）
  certPem: string
  keyPem: string
  fingerprint: string // 64 位小写 SHA-256 hex（基于 DER 证书）
  shortCode: string // 如 "A1B2-C3D4"，供手动配对核对
  createdAt: number
}

export interface SecretCodec {
  encrypt(plain: string): string
  decrypt(cipher: string): string
}

const plainCodec: SecretCodec = {
  encrypt: (p) => `plain:${Buffer.from(p, 'utf8').toString('base64')}`,
  decrypt: (c) => (c.startsWith('plain:') ? Buffer.from(c.slice(6), 'base64').toString('utf8') : '')
}

/**
 * 计算 PEM 证书 DER 内容的 SHA-256 指纹（64 位小写十六进制）。
 */
export function certPemFingerprint(certPem: string): string {
  const b64 = certPem
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s+/g, '')
  const der = Buffer.from(b64, 'base64')
  return createHash('sha256').update(der).digest('hex')
}

export function formatShortCode(fingerprint: string): string {
  const up = fingerprint.slice(0, 8).toUpperCase()
  return `${up.slice(0, 4)}-${up.slice(4, 8)}`
}

/**
 * 使用 node-forge 生成兼容 Android Conscrypt / OkHttp TLS 1.3 的标准 X.509 v3 服务器证书。
 */
export function generateSelfSignedCert(commonName = 'SaydraLink'): ServerCertBundle {
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = randomBytes(16).toString('hex')
  const now = new Date()
  cert.validity.notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000)
  cert.validity.notAfter = new Date(now.getTime() + 3 * 365 * 24 * 60 * 60 * 1000)

  const attrs = [
    { name: 'commonName', value: commonName },
    { name: 'organizationName', value: 'Saydra Link LAN' }
  ]
  cert.setSubject(attrs)
  cert.setIssuer(attrs)
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    {
      name: 'subjectAltName',
      altNames: [
        { type: 2, value: 'localhost' },
        { type: 7, ip: '127.0.0.1' }
      ]
    }
  ])

  cert.sign(keys.privateKey, forge.md.sha256.create())

  const certPem = forge.pki.certificateToPem(cert)
  const keyPem = forge.pki.privateKeyToPem(keys.privateKey)
  const fingerprint = certPemFingerprint(certPem)
  return {
    serverId: randomUUID(),
    certPem,
    keyPem,
    fingerprint,
    shortCode: formatShortCode(fingerprint),
    createdAt: Date.now()
  }
}

interface StoredCertFile {
  serverId?: string
  certPem: string
  encryptedKey: string
  createdAt: number
}

/**
 * 读取或首次生成持久化的 TLS 服务器证书，私钥通过外部注入的加密器（如 Electron safeStorage）保存。
 */
export function loadOrCreateServerCert(dataDir: string, codec: SecretCodec = plainCodec): ServerCertBundle {
  const file = join(dataDir, 'lan-cert.json')
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredCertFile
      const keyPem = codec.decrypt(parsed.encryptedKey)
      if (parsed.certPem && keyPem && keyPem.includes('PRIVATE KEY')) {
        const fingerprint = certPemFingerprint(parsed.certPem)
        // 旧版 lan-cert.json 若尚未记录 serverId，则补充一次并落盘保持后续稳定不变
        const serverId = parsed.serverId || randomUUID()
        if (!parsed.serverId) {
          writeFileSync(file, JSON.stringify({ ...parsed, serverId }, null, 2), 'utf8')
        }
        return {
          serverId,
          certPem: parsed.certPem,
          keyPem,
          fingerprint,
          shortCode: formatShortCode(fingerprint),
          createdAt: parsed.createdAt || Date.now()
        }
      }
    } catch {
      // 证书损坏或加密密钥失效时自动重新生成
    }
  }

  const bundle = generateSelfSignedCert('SaydraLink')
  mkdirSync(dirname(file), { recursive: true })
  const toSave: StoredCertFile = {
    serverId: bundle.serverId,
    certPem: bundle.certPem,
    encryptedKey: codec.encrypt(bundle.keyPem),
    createdAt: bundle.createdAt
  }
  writeFileSync(file, JSON.stringify(toSave, null, 2), 'utf8')
  return bundle
}
