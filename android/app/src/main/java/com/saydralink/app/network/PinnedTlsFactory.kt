package com.saydralink.app.network

import android.annotation.SuppressLint
import okhttp3.OkHttpClient
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * 基于标准 TLS 1.3 / OkHttp 的证书 SHA-256 指纹钉扎工厂：
 * 仅信任与已配对电脑证书 DER SHA-256 完全一致的服务端，杜绝局域网中间人劫持。
 */
object PinnedTlsFactory {

    fun sha256Hex(cert: X509Certificate): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun shortCodeOf(fingerprintHex: String): String {
        val clean = fingerprintHex.replace("-", "").uppercase()
        return if (clean.length >= 8) "${clean.substring(0, 4)}-${clean.substring(4, 8)}" else clean
    }

    /**
     * 构建严格校验证书 SHA-256 指纹的 OkHttpClient（用于已扫码配对和全部 WSS 通信）。
     */
    @SuppressLint("CustomX509TrustManager")
    fun buildPinnedClient(expectedFingerprintHex: String, readTimeoutSec: Long = 0): OkHttpClient {
        val expected = expectedFingerprintHex.trim().lowercase()
        val trustManager = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) = Unit
            override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
                val leaf = chain.firstOrNull() ?: throw CertificateException("服务端未提供 TLS 证书")
                val actual = sha256Hex(leaf)
                if (!actual.equals(expected, ignoreCase = true)) {
                    throw CertificateException("服务端证书指纹不匹配（期望 ${expected.take(12)}，实际 ${actual.take(12)}）")
                }
            }
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }

        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(null, arrayOf<TrustManager>(trustManager), SecureRandom())

        return OkHttpClient.Builder()
            .sslSocketFactory(sslContext.socketFactory, trustManager)
            // 局域网自签名证书通过完整 SHA-256 指纹钉扎验证身份，允许直连私有 IP
            .hostnameVerifier { _, session ->
                val leaf = session.peerCertificates.firstOrNull() as? X509Certificate ?: return@hostnameVerifier false
                sha256Hex(leaf).equals(expected, ignoreCase = true)
            }
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(readTimeoutSec, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .pingInterval(10, TimeUnit.SECONDS)
            .build()
    }

    /**
     * 仅用于手动配对第一步：校验 8 位证书校验短码（如 A1B2-C3D4），通过后返回完整 64 位 SHA-256 指纹。
     */
    @SuppressLint("CustomX509TrustManager")
    fun buildShortCodeProbeClient(expectedShortCode: String, onCapturedFingerprint: (String) -> Unit): OkHttpClient {
        val normalized = expectedShortCode.replace("-", "").replace(" ", "").uppercase()
        val trustManager = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) = Unit
            override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
                val leaf = chain.firstOrNull() ?: throw CertificateException("服务端未提供 TLS 证书")
                val actualFp = sha256Hex(leaf)
                val actualPrefix = actualFp.take(8).uppercase()
                if (normalized.length == 8 && actualPrefix != normalized) {
                    throw CertificateException("证书校验短码不匹配（期望 ${shortCodeOf(normalized)}，实际 ${shortCodeOf(actualFp)}）")
                }
                onCapturedFingerprint(actualFp)
            }
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }

        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(null, arrayOf<TrustManager>(trustManager), SecureRandom())

        return OkHttpClient.Builder()
            .sslSocketFactory(sslContext.socketFactory, trustManager)
            .hostnameVerifier { _, session ->
                val leaf = session.peerCertificates.firstOrNull() as? X509Certificate ?: return@hostnameVerifier false
                val actualPrefix = sha256Hex(leaf).take(8).uppercase()
                normalized.length != 8 || actualPrefix == normalized
            }
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .writeTimeout(8, TimeUnit.SECONDS)
            .build()
    }
}
