package com.saydralink.app.data

import android.content.ClipDescription
import android.os.Build

/**
 * Android 端剪贴板隐私保护：
 * - 尊重 Android 13+ 系统敏感剪贴板标记（EXTRA_IS_SENSITIVE）
 * - 本地启发式识别验证码、密码、银行卡号（Luhn 校验）、API Key、私钥等敏感信息
 * - 绝不向任何日志输出完整剪贴板内容
 */
object ClipboardPrivacy {
    private val URL_REGEX = Regex("^https?://\\S+$", RegexOption.IGNORE_CASE)
    private val PRIVATE_KEY_REGEX = Regex("-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")
    private val API_KEY_REGEX = Regex(
        "\\b(?:sk-[A-Za-z0-9_\\-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z\\-_]{25,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z\\-]{10,})\\b"
    )
    private val BEARER_REGEX = Regex("(?i)\\bBearer\\s+[A-Za-z0-9._\\-]{20,}")
    private val PASSWORD_ASSIGN_REGEX = Regex("(?i)(?:密码|口令|password|passwd|pwd|secret|token)\\s*[:：=]\\s*\\S{4,}")
    private val OTP_CONTEXT_REGEX = Regex("(?:验证码|校验码|动态码|短信码|安全码|OTP|verification\\s*code|passcode)", RegexOption.IGNORE_CASE)
    private val OTP_DIGITS_REGEX = Regex("(?<!\\d)\\d{4,8}(?!\\d)")
    private val PURE_OTP_REGEX = Regex("^\\s*\\d{4,6}\\s*$")
    private val CARD_CANDIDATE_REGEX = Regex("\\b(?:\\d[ -]?){13,19}\\b")

    fun isUrl(text: String): Boolean {
        val t = text.trim()
        return t.length <= 2048 && !t.contains('\n') && URL_REGEX.matches(t)
    }

    fun isSystemMarkedSensitive(description: ClipDescription?): Boolean {
        val extras = description?.extras ?: return false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (extras.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false)) return true
        }
        return extras.getBoolean("android.content.extra.IS_SENSITIVE", false) ||
            extras.getBoolean("android.content.extra.IS_REMOTE_DEVICE", false)
    }

    /**
     * 检测文本是否疑似敏感内容；返回命中的原因标签，未命中返回 null。
     * 注意：启发式规则无法保证 100% 准确，UI 须明确告知用户。
     */
    fun detectSensitiveReason(text: String): String? {
        val t = text.trim()
        if (t.isEmpty()) return null
        if (PRIVATE_KEY_REGEX.containsMatchIn(t)) return "私钥片段"
        if (API_KEY_REGEX.containsMatchIn(t)) return "API Key / 访问令牌"
        if (BEARER_REGEX.containsMatchIn(t)) return "Bearer 认证令牌"
        if (PASSWORD_ASSIGN_REGEX.containsMatchIn(t)) return "密码或密钥字段"
        if (t.length <= 120 && OTP_CONTEXT_REGEX.containsMatchIn(t) && OTP_DIGITS_REGEX.containsMatchIn(t)) {
            return "短信/登录验证码"
        }
        if (PURE_OTP_REGEX.matches(t)) return "疑似纯数字验证码"
        for (m in CARD_CANDIDATE_REGEX.findAll(t)) {
            val digits = m.value.filter { it.isDigit() }
            if (digits.length in 13..19 && passesLuhn(digits)) {
                return "疑似银行卡号"
            }
        }
        return null
    }

    fun passesLuhn(digits: String): Boolean {
        var sum = 0
        var doubleIt = false
        for (i in digits.length - 1 downTo 0) {
            var d = digits[i] - '0'
            if (d !in 0..9) return false
            if (doubleIt) {
                d *= 2
                if (d > 9) d -= 9
            }
            sum += d
            doubleIt = !doubleIt
        }
        return sum > 0 && sum % 10 == 0
    }
}
