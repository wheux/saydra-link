package com.saydralink.app.speech

import android.content.Context
import org.json.JSONObject

/**
 * Android 端学科语音与智能口语整理引擎（与桌面端共用 shared-rules/subject-rules.json）：
 * - 支持 6 大学科模式：日常 / 数学 / 物理 / 化学 / 生物 / 智能识别
 * - 支持 3 种输出格式：普通 Unicode / LaTeX / Markdown 数学公式
 * - 支持口语清理、语义去重、口误修正、专有名词规范化与个人学科词典替换
 */
enum class SubjectMode(val wireValue: String, val label: String, val shortLabel: String) {
    DAILY("daily", "日常模式", "日常"),
    MATH("math", "数学模式", "数学"),
    PHYSICS("physics", "物理模式", "物理"),
    CHEMISTRY("chemistry", "化学模式", "化学"),
    BIOLOGY("biology", "生物模式", "生物"),
    AUTO("auto", "智能识别模式", "智能");

    companion object {
        fun fromWire(v: String?): SubjectMode = entries.firstOrNull { it.wireValue == v } ?: AUTO
    }
}

enum class FormulaOutputFormat(val wireValue: String, val label: String, val shortLabel: String) {
    UNICODE("unicode", "普通 Unicode 文本", "Unicode"),
    LATEX("latex", "LaTeX 公式", "LaTeX"),
    MARKDOWN("markdown", "Markdown 数学公式", "MD公式");

    companion object {
        fun fromWire(v: String?): FormulaOutputFormat = entries.firstOrNull { it.wireValue == v } ?: UNICODE
    }
}

enum class SpeechProcessMode(val wireValue: String, val label: String) {
    RAW("raw", "原始识别"),
    LOCAL_RULES("local_rules", "仅本地规则"),
    HYBRID_AI("hybrid_ai", "本地规则 + AI 纠错"),
    AI_POLISH("ai_polish", "AI 纠错 + 润色");

    companion object {
        fun fromWire(v: String?): SpeechProcessMode = entries.firstOrNull { it.wireValue == v } ?: LOCAL_RULES
    }
}

data class SubjectDictRule(
    val id: String,
    val from: String,
    val to: String,
    val subjects: List<String> = emptyList(),
    val caseSensitive: Boolean = false,
    val enabled: Boolean = true,
    val priority: Int = 10
)

data class LocalTransformOutput(
    val rawText: String,
    val cleanedText: String,
    val convertedText: String,
    val detectedSubject: SubjectMode
)

object SubjectSpeechEngine {
    private data class SymbolPair(val spoken: String, val unicode: String, val latex: String, val always: Boolean = false)
    private data class ProperNoun(val aliases: List<String>, val target: String)

    @Volatile private var loaded = false
    private var properNouns: List<ProperNoun> = emptyList()
    private var greekLetters: Map<String, Pair<String, String>> = emptyMap()
    private var chemIons: List<SymbolPair> = emptyList()
    private var chemCompounds: List<SymbolPair> = emptyList()
    private var bioTerms: List<SymbolPair> = emptyList()

    private val superscripts = mapOf(
        '0' to '⁰', '1' to '¹', '2' to '²', '3' to '³', '4' to '⁴',
        '5' to '⁵', '6' to '⁶', '7' to '⁷', '8' to '⁸', '9' to '⁹',
        '+' to '⁺', '-' to '⁻', 'n' to 'ⁿ', '/' to 'ᐟ'
    )
    private val subscripts = mapOf(
        '0' to '₀', '1' to '₁', '2' to '₂', '3' to '₃', '4' to '₄',
        '5' to '₅', '6' to '₆', '7' to '₇', '8' to '₈', '9' to '₉',
        'n' to 'ₙ', 'i' to 'ᵢ', 'k' to 'ₖ', 't' to 'ₜ', 'x' to 'ₓ'
    )
    private val cnDigits = mapOf(
        '零' to 0, '〇' to 0, '一' to 1, '二' to 2, '两' to 2, '三' to 3,
        '四' to 4, '五' to 5, '六' to 6, '七' to 7, '八' to 8, '九' to 9
    )
    private val fractions = mapOf(
        "1/2" to "½", "1/3" to "⅓", "2/3" to "⅔", "1/4" to "¼", "3/4" to "¾",
        "1/5" to "⅕", "2/5" to "⅖", "3/5" to "⅗", "4/5" to "⅘"
    )

    @Synchronized
    fun ensureLoaded(context: Context) {
        if (loaded) return
        val raw = runCatching {
            context.assets.open("rules/subject-rules.json").bufferedReader(Charsets.UTF_8).use { it.readText() }
        }.getOrNull() ?: return
        loadFromJson(raw)
    }

    @Synchronized
    fun loadFromJson(rawJson: String) {
        val obj = JSONObject(rawJson)
        val pnArr = obj.optJSONArray("properNouns")
        properNouns = buildList {
            if (pnArr != null) {
                for (i in 0 until pnArr.length()) {
                    val item = pnArr.optJSONObject(i) ?: continue
                    val fromArr = item.optJSONArray("from") ?: continue
                    val aliases = (0 until fromArr.length()).map { fromArr.optString(it) }.filter { it.isNotBlank() }
                    val to = item.optString("to")
                    if (aliases.isNotEmpty() && to.isNotBlank()) add(ProperNoun(aliases, to))
                }
            }
        }
        val grObj = obj.optJSONObject("greekLetters")
        greekLetters = buildMap {
            grObj?.keys()?.forEach { k ->
                val v = grObj.optJSONObject(k)
                if (v != null) put(k, v.optString("unicode") to v.optString("latex"))
            }
        }
        chemIons = parseSymbolArray(obj.optJSONArray("chemistryIons"))
        chemCompounds = parseSymbolArray(obj.optJSONArray("chemistryCompounds"))
        bioTerms = parseSymbolArray(obj.optJSONArray("biologyTerms"))
        loaded = true
    }

    private fun parseSymbolArray(arr: org.json.JSONArray?): List<SymbolPair> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                add(
                    SymbolPair(
                        spoken = o.optString("spoken"),
                        unicode = o.optString("unicode"),
                        latex = o.optString("latex"),
                        always = o.optBoolean("always", false)
                    )
                )
            }
        }
    }

    fun parseChineseNumber(raw: String): String? {
        val s = raw.trim()
        if (s.isEmpty()) return null
        if (Regex("^-?\\d+(?:\\.\\d+)?$").matches(s)) return s
        var neg = false
        var body = s
        if (body.startsWith("负") || body.startsWith("-")) {
            neg = true
            body = body.drop(1)
        }
        if (body.isEmpty()) return null
        val parts = body.split("点")
        if (parts.size > 2) return null
        val intVal = parseCnInt(parts[0]) ?: return null
        val dec = if (parts.size == 2) {
            if (parts[1].isEmpty()) return null
            buildString {
                for (ch in parts[1]) {
                    when {
                        ch.isDigit() -> append(ch)
                        cnDigits.containsKey(ch) -> append(cnDigits[ch])
                        else -> return null
                    }
                }
            }
        } else ""
        return "${if (neg) "-" else ""}$intVal${if (dec.isNotEmpty()) ".$dec" else ""}"
    }

    private fun parseCnInt(s: String): Int? {
        if (s.isEmpty()) return null
        s.toIntOrNull()?.let { return it }
        if (s.all { cnDigits.containsKey(it) }) {
            return s.map { cnDigits[it]!! }.joinToString("").toIntOrNull()
        }
        var total = 0
        var section = 0
        var num = 0
        for (ch in s) {
            when {
                cnDigits.containsKey(ch) -> num = cnDigits[ch]!!
                ch == '十' -> {
                    section += (if (num == 0 && section == 0) 1 else num) * 10
                    num = 0
                }
                ch == '百' -> {
                    if (num == 0) return null
                    section += num * 100
                    num = 0
                }
                ch == '千' -> {
                    if (num == 0) return null
                    section += num * 1000
                    num = 0
                }
                else -> return null
            }
        }
        return total + section + num
    }

    private fun toSup(expr: String): String =
        if (expr.all { superscripts.containsKey(it) }) expr.map { superscripts[it]!! }.joinToString("") else "^($expr)"

    private fun toSub(expr: String): String =
        if (expr.all { subscripts.containsKey(it) }) expr.map { subscripts[it]!! }.joinToString("") else "_$expr"

    fun detectSubject(text: String): SubjectMode {
        if (Regex("DNA|RNA|mRNA|tRNA|rRNA|ATP|ADP|NADPH|大\\s*[A-Z]\\s*小\\s*[a-z]|自交|杂交|子一代|子二代|二倍体", RegexOption.IGNORE_CASE).containsMatchIn(text)) {
            return SubjectMode.BIOLOGY
        }
        if (Regex("硫酸根|碳酸根|氢氧根|铵根|三价铁|亚铁离子|氢氧化钠|二氧化碳气体|可逆反应|摩尔每升|化学方程式|沉淀").containsMatchIn(text)) {
            return SubjectMode.CHEMISTRY
        }
        if (Regex("F\\s*等于\\s*M\\s*A|米每秒|米每二次方秒|欧姆|微法|初速度|德尔塔\\s*[tT]|二分之一\\s*M\\s*V", RegexOption.IGNORE_CASE).containsMatchIn(text)) {
            return SubjectMode.PHYSICS
        }
        if (Regex("的平方|的立方|的三次方|次方|根号|大于等于|小于等于|不等于|对数|三角形|垂直于|阿尔法|贝塔|下标|分之").containsMatchIn(text)) {
            return SubjectMode.MATH
        }
        return SubjectMode.DAILY
    }

    fun transform(
        rawText: String,
        subject: SubjectMode,
        format: FormulaOutputFormat,
        customRules: List<SubjectDictRule> = emptyList()
    ): LocalTransformOutput {
        var cleaned = rawText
            .replace(Regex("(^|[，,。！？!?\\n]\\s*)(?:嗯+|呃+|额+|啊+|那个|就是说|然后呢)[，,\\s]*"), "$1")
            .replace(Regex("([\\u4e00-\\u9fff]{2,6})[，,\\s]+\\1"), "$1")
            .replace(
                Regex("(第[一二三四五六七八九十\\d]+[题问步项])[，,\\s]*(?:哦|噢)?(?:不对|不是)[，,\\s]*(?:是|应该是)?\\s*(第[一二三四五六七八九十\\d]+[题问步项])"),
                "$2"
            )
            .replace(
                Regex("([加减乘除到为成选改])\\s*([负一二三四五六七八九十百千万点两\\d]+(?:[盘点个次])?)[，,\\s]*(?:哦)?(?:不对|不是|算了)[，,\\s]*(?:还是|应该是|是)?\\s*([加减乘除到为成选改]?\\s*[负一二三四五六七八九十百千万点两\\d]+(?:[盘点个次])?)")
            ) { m ->
                val nxt = m.groupValues[3].trim()
                if (nxt.isNotEmpty() && nxt[0] in "加减乘除到为成选改") nxt else m.groupValues[1] + nxt
            }
            .trim()

        // 专有名词规范化
        for (pn in properNouns) {
            for (alias in pn.aliases) {
                cleaned = cleaned.replace(Regex(Regex.escape(alias), RegexOption.IGNORE_CASE), pn.target)
            }
        }

        val resolvedSubject = if (subject == SubjectMode.AUTO) detectSubject(cleaned) else subject

        // 个人学科词典替换
        var working = cleaned
        val activeRules = customRules
            .filter { it.enabled && it.from.isNotBlank() && (it.subjects.isEmpty() || it.subjects.contains(resolvedSubject.wireValue)) }
            .sortedByDescending { it.priority }
        for (r in activeRules) {
            val opts = if (r.caseSensitive) emptySet() else setOf(RegexOption.IGNORE_CASE)
            working = working.replace(Regex(Regex.escape(r.from), opts), r.to)
        }

        val spans = mutableListOf<Pair<String, String>>()
        fun ph(u: String, l: String): String {
            val idx = spans.size
            spans.add(u to l)
            return "\uE000$idx\uE001"
        }

        val numCls = "[负一二三四五六七八九十百千万点两\\d]+"
        if (resolvedSubject == SubjectMode.PHYSICS) {
            working = working
                .replace(Regex("F\\s*等于\\s*M\\s*A", RegexOption.IGNORE_CASE)) { ph("F = ma", "F = ma") }
                .replace(Regex("二分之一\\s*M\\s*V\\s*的?平方", RegexOption.IGNORE_CASE)) { ph("½mv²", "\\frac{1}{2}mv^{2}") }
                .replace(Regex("初速度\\s*[Vv]\\s*[零0]")) { ph("v₀", "v_{0}") }
                .replace(Regex("德尔塔\\s*([tTxX])")) { m ->
                    val v = if (m.groupValues[1] == "T") "t" else m.groupValues[1]
                    ph("Δ$v", "\\Delta $v")
                }
                .replace(Regex("($numCls)\\s*乘以?\\s*十的\\s*(负?$numCls)\\s*次方\\s*(米每秒|米每二次方秒)?")) { m ->
                    val a = parseChineseNumber(m.groupValues[1]) ?: m.groupValues[1]
                    val e = parseChineseNumber(m.groupValues[2]) ?: m.groupValues[2]
                    val unit = when (m.groupValues[3]) {
                        "米每秒" -> " m/s" to " \\text{ m/s}"
                        "米每二次方秒" -> " m/s²" to " \\text{ m/s}^{2}"
                        else -> "" to ""
                    }
                    ph("${a}×10${toSup(e)}${unit.first}", "$a\\times 10^{$e}${unit.second}")
                }
                .replace(Regex("($numCls)\\s*米每二次方秒")) { m ->
                    val n = parseChineseNumber(m.groupValues[1]) ?: m.groupValues[1]
                    ph("$n m/s²", "$n\\ \\text{m/s}^{2}")
                }
                .replace("欧姆", ph("Ω", "\\Omega"))
                .replace("微法", ph("μF", "\\mu\\text{F}"))
        }

        if (resolvedSubject == SubjectMode.MATH || resolvedSubject == SubjectMode.PHYSICS) {
            working = working
                .replace(Regex("以\\s*($numCls|[A-Za-z])\\s*为底\\s*($numCls|[A-Za-z])\\s*的对数")) { m ->
                    val b = parseChineseNumber(m.groupValues[1]) ?: m.groupValues[1]
                    val a = parseChineseNumber(m.groupValues[2]) ?: m.groupValues[2]
                    ph("log${toSub(b)}$a", "\\log_{$b}$a")
                }
                .replace(Regex("根号下\\s*([A-Za-z0-9一二三四五六七八九十加减\\s]+?)(?=[，,。！？]|等于|$)")) { m ->
                    val inner = m.groupValues[1].trim()
                        .replace(Regex("\\s*加\\s*"), "+")
                        .replace(Regex("\\s*减\\s*"), "-")
                        .replace(Regex(numCls)) { parseChineseNumber(it.value) ?: it.value }
                        .replace("X", "x").replace("Y", "y")
                    ph("√($inner)", "\\sqrt{$inner}")
                }
                .replace(Regex("根号\\s*($numCls|[A-Za-z])")) { m ->
                    val v = parseChineseNumber(m.groupValues[1]) ?: m.groupValues[1].lowercase()
                    ph("√$v", "\\sqrt{$v}")
                }
                .replace(Regex("函数\\s*([fFgG])\\s*括号\\s*([A-Za-z])")) { m ->
                    val u = "${m.groupValues[1].lowercase()}(${m.groupValues[2].lowercase()})"
                    ph(u, u)
                }
                .replace(Regex("三角形\\s*([A-Za-z]{3})")) { m ->
                    val p = m.groupValues[1].uppercase()
                    ph("△$p", "\\triangle $p")
                }
                .replace(Regex("([A-Za-z]{2})\\s*垂直于?\\s*([A-Za-z]{2})")) { m ->
                    val a = m.groupValues[1].uppercase()
                    val b = m.groupValues[2].uppercase()
                    ph("$a ⊥ $b", "$a \\perp $b")
                }
                .replace(Regex("([A-Za-z])\\s*下标\\s*([A-Za-z0-9一二三四五六七八九十零]+)")) { m ->
                    val b = m.groupValues[1].lowercase()
                    val s = parseChineseNumber(m.groupValues[2]) ?: m.groupValues[2].lowercase()
                    ph("$b${toSub(s)}", "${b}_{$s}")
                }
                .replace(Regex("($numCls|[A-Za-z])\\s*的\\s*(负?$numCls|[nm])\\s*次方")) { m ->
                    val b = parseChineseNumber(m.groupValues[1]) ?: if (m.groupValues[1] in setOf("X", "Y", "Z")) m.groupValues[1].lowercase() else m.groupValues[1]
                    val e = parseChineseNumber(m.groupValues[2]) ?: m.groupValues[2].lowercase()
                    ph("$b${toSup(e)}", "${b}^{$e}")
                }
                .replace(Regex("($numCls|[A-Za-z])\\s*的?平方")) { m ->
                    val b = parseChineseNumber(m.groupValues[1]) ?: if (m.groupValues[1] in setOf("X", "Y", "Z")) m.groupValues[1].lowercase() else m.groupValues[1]
                    ph("${b}²", "${b}^{2}")
                }
                .replace(Regex("($numCls|[A-Za-z])\\s*的?立方")) { m ->
                    val b = parseChineseNumber(m.groupValues[1]) ?: if (m.groupValues[1] in setOf("X", "Y", "Z")) m.groupValues[1].lowercase() else m.groupValues[1]
                    ph("${b}³", "${b}^{3}")
                }
                .replace(Regex("($numCls)\\s*分之\\s*($numCls)")) { m ->
                    val den = parseChineseNumber(m.groupValues[1]) ?: m.groupValues[1]
                    val num = parseChineseNumber(m.groupValues[2]) ?: m.groupValues[2]
                    val u = fractions["$num/$den"] ?: "$num/$den"
                    ph(u, "\\frac{$num}{$den}")
                }
                .replace(Regex("($numCls)\\s*([XYZxyz])")) { m ->
                    val n = parseChineseNumber(m.groupValues[1]) ?: m.groupValues[1]
                    val expr = "$n${m.groupValues[2].lowercase()}"
                    ph(expr, expr)
                }
                .replace("大于等于", ph(" ≥ ", " \\ge "))
                .replace("小于等于", ph(" ≤ ", " \\le "))
                .replace("不等于", ph(" ≠ ", " \\ne "))
                .replace(Regex("(?<![学苹分一党流])派(?![人遣出所对头])")) { ph("π", "\\pi") }

            for ((spoken, pair) in greekLetters) {
                working = working.replace(spoken, ph(pair.first, pair.second))
            }
            working = working
                .replace(Regex("\\s*加\\s*($numCls|[A-Za-z]|\uE000\\d+\uE001)")) { m ->
                    val r = parseChineseNumber(m.groupValues[1]) ?: m.groupValues[1]
                    "${ph(" + ", "+")}$r"
                }
                .replace(Regex("\\s*减\\s*($numCls|[A-Za-z]|\uE000\\d+\uE001)")) { m ->
                    val r = parseChineseNumber(m.groupValues[1]) ?: m.groupValues[1]
                    "${ph(" - ", "-")}$r"
                }
                .replace(Regex("\\s*等于\\s*($numCls|[A-Za-z]|\uE000\\d+\uE001)")) { m ->
                    val r = parseChineseNumber(m.groupValues[1]) ?: m.groupValues[1]
                    "${ph(" = ", " = ")}$r"
                }
        }

        if (resolvedSubject == SubjectMode.CHEMISTRY) {
            for (ion in chemIons) {
                working = working.replace(ion.spoken, ph(ion.unicode, ion.latex))
            }
            working = working
                .replace(Regex("可逆反应(?:符号)?"), ph("⇌", "\\rightleftharpoons"))
                .replace(Regex("($numCls)\\s*摩尔每升")) { m ->
                    val n = parseChineseNumber(m.groupValues[1]) ?: m.groupValues[1]
                    ph("$n mol/L", "$n\\ \\text{mol/L}")
                }
            for (c in chemCompounds.filter { it.always }) {
                working = working.replace(c.spoken, ph(c.unicode, c.latex))
            }
            val proseQuestion = Regex("为什么|有什么性质|的作用|的用途|怎么保存").containsMatchIn(working) &&
                !Regex("生成|方程式|加|等于|→|⇌|mol/L|沉淀|气体|离子").containsMatchIn(working)
            if (!proseQuestion) {
                for (c in chemCompounds.filterNot { it.always }) {
                    working = working.replace(c.spoken, ph(c.unicode, c.latex))
                }
            }
        }

        if (resolvedSubject == SubjectMode.BIOLOGY) {
            fun parseGeno(raw: String): String =
                Regex("(大|小)\\s*([A-Za-z])").findAll(raw).joinToString("") {
                    if (it.groupValues[1] == "大") it.groupValues[2].uppercase() else it.groupValues[2].lowercase()
                }
            working = working
                .replace(Regex("((?:(?:大|小)\\s*[A-Za-z]\\s*){2,6})自交")) { m ->
                    val g = parseGeno(m.groupValues[1])
                    ph("$g × $g", "$g \\times $g")
                }
                .replace(Regex("((?:(?:大|小)\\s*[A-Za-z]\\s*){2,6})")) { m ->
                    val g = parseGeno(m.groupValues[1])
                    ph(g, g)
                }
                .replace(Regex("(?:二倍体|单倍体)?\\s*($numCls)\\s*[nN]\\s*等于\\s*($numCls)")) { m ->
                    val k = parseChineseNumber(m.groupValues[1]) ?: m.groupValues[1]
                    val tot = parseChineseNumber(m.groupValues[2]) ?: m.groupValues[2]
                    ph("${k}n = $tot", "${k}n = $tot")
                }
            for (t in bioTerms) {
                working = working.replace(Regex(Regex.escape(t.spoken), RegexOption.IGNORE_CASE), ph(t.unicode, t.latex))
            }
        }

        val rendered = when (format) {
            FormulaOutputFormat.UNICODE -> working.replace(Regex("\uE000(\\d+)\uE001")) { spans[it.groupValues[1].toInt()].first }
            FormulaOutputFormat.LATEX -> working.replace(Regex("\uE000(\\d+)\uE001")) { spans[it.groupValues[1].toInt()].second }
            FormulaOutputFormat.MARKDOWN -> working.replace(
                Regex("(?:\uE000\\d+\uE001)(?:[\\sA-Za-z0-9+\\-*/=()^_.,]*(?:\uE000\\d+\uE001|[A-Za-z0-9]))*")
            ) { cluster ->
                val inner = cluster.value.replace(Regex("\uE000(\\d+)\uE001")) { spans[it.groupValues[1].toInt()].second }.trim()
                if (inner.isNotEmpty()) "$$inner$" else ""
            }
        }.replace(Regex("\\s{2,}"), " ").trim()

        return LocalTransformOutput(
            rawText = rawText,
            cleanedText = cleaned,
            convertedText = rendered,
            detectedSubject = resolvedSubject
        )
    }
}
