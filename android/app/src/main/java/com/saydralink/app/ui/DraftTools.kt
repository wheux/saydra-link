package com.saydralink.app.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp

// HD, ADPCM, AEC, NS, AGC，沿用现有音频链路。
internal val micScenes = linkedMapOf(
    "会议" to listOf(true, true, true, true, true),
    "游戏" to listOf(true, false, true, true, false),
    "语音" to listOf(false, true, true, true, true),
    "原声" to listOf(true, false, false, false, false)
)

private const val correction = """[，,、 ]+(?:啊|哦|嗯|呃)?(?:不对|说错了|我刚才说错了|改成)[，,、 ]*(?:应该是|还是|是|改成)?\s*"""
private val variants = listOf(
    """[a-zA-Z] *盘""", """[一二三四五六七八九十两\d]{1,3}点(?:半|[一二三四五六七八九十两\d]+分)?""",
    """第[一二三四五六七八九十\d]+题""", """第[一二三四五六七八九十\d]+问""",
    """(?:周|星期)[一二三四五六日天]""", """(?:今天|明天|后天)"""
).map { Regex("($it)$correction($it)") }

internal fun tidyDraftPart(raw: String): String {
    var line = raw.trim().replace(Regex("""(^|[，,。 ])(?:嗯+|呃+|那个|就是说)[，, ]+"""), "$1")
        .replace(Regex("""(其他|这个|那个|我们|可以|需要)[，, ]*\1"""), "$1")
        .replace("其其他", "其他")
    repeat(4) {
        val before = line
        for (rule in variants) line = rule.replace(line) { it.groupValues[2] }
        if (before == line) return line.trim()
    }
    return line.trim()
}

internal fun composeDraft(raw: String, goal: String): String {
    val items = raw.lines().map(::tidyDraftPart).filter(String::isNotBlank)
    if (items.isEmpty()) return ""
    if (goal == "仅纠错") return items.joinToString("\n")
    val header = when (goal) {
        "开发" -> "请按以下要求实现并验证修改。遇到不明确的需求，先向我确认。"
        "讨论" -> "请先分析以下想法，比较可选方案，暂时不要执行。"
        else -> "请结合以下内容回答我的问题。"
    }
    return header + "\n\n" + items.mapIndexed { i, text -> "${i + 1}. $text" }.joinToString("\n")
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun DraftTools(raw: String, enabled: Boolean, onChange: (String) -> Unit) {
    var goal by rememberSaveable { mutableStateOf("仅纠错") }
    var backup by rememberSaveable { mutableStateOf<String?>(null) }
    val clipboard = LocalClipboardManager.current
    if (raw.isBlank()) {
        Text("分次听写会逐段追加。可以先整理，再复制或发到电脑。", style = MaterialTheme.typography.bodySmall)
        return
    }
    val preview = remember(raw, goal) { composeDraft(raw, goal) }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        listOf("仅纠错", "提问", "讨论", "开发").forEach { kind ->
            FilterChip(goal == kind, { goal = kind }, label = { Text(kind) })
        }
    }
    if (preview.isNotBlank() && preview != raw) {
        Surface(shape = MaterialTheme.shapes.medium, color = MaterialTheme.colorScheme.secondaryContainer) {
            Column(Modifier.fillMaxWidth().padding(12.dp)) {
                Text("本地预览 · 原稿未变", style = MaterialTheme.typography.labelMedium)
                Text(preview, modifier = Modifier.padding(vertical = 8.dp))
                Row {
                    TextButton(onClick = { clipboard.setText(AnnotatedString(preview)) }) { Text("复制预览") }
                    TextButton(enabled = enabled, onClick = { backup = raw; onChange(preview); goal = "仅纠错" }) { Text("应用到草稿") }
                }
            }
        }
    }
    backup?.let { original ->
        TextButton(enabled = enabled, onClick = { onChange(original); backup = null }) { Text("恢复整理前原稿") }
    }
}
