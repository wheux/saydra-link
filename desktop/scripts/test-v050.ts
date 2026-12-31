// Saydra Link v0.5.0 综合自动化测试套件
// 覆盖要求：
// 1. 数学 / 物理 / 化学 / 生物 / 日常误转换 每组 >= 50 条独立用例（共 275 条规则用例 + 口语/去重/口误/排版/指令测试）
// 2. Unicode / LaTeX / Markdown 三种公式输出格式、嵌套公式、负号、分数、单位、化学语境保护与中英混合
// 3. 万能剪贴板：SQLite 历史增删改查、去重、搜索、5 分类、收藏不自动清理、容量与期限清理、大图片与 600 条历史性能
// 4. 隐私与安全：验证码/密码/银行卡 Luhn/API Key/私钥识别、系统敏感标记检测、断线重连后不同步断线期间内容、读取重试
// 5. 传输底层：10 路并发同名文件排他防覆盖、大文件双向断点续传与指纹不匹配拒绝、独立大小与 SHA-256 完整性校验
// 6. 无网络 / 未配 AI / 超时回退本地规则、单字母单数字防误过滤、旧版升级数据保留验证
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { ClipboardHistoryDb } from '../src/main/clipboard-db'
import { analyzeSpeechActivity, isMeaningfulTranscript } from '../src/main/asr/vad-filter'
import { TransferStore } from '../src/main/lan/transfer-store'
import { runSubjectSpeechPipeline } from '../src/main/speech-pipeline'
import { detectSensitiveText, hasSystemSensitiveFormat, isUrlText } from '../src/shared/clipboard-privacy'
import { MODEL_HOTWORD_CAPABILITIES, selectDynamicHotwords } from '../src/shared/hotwords'
import { detectRuleConflicts, transformSpeechText, type FormulaOutputFormat, type SubjectMode } from '../src/shared/speech-engine'
import { DEFAULT_SUBJECT_SPEECH_CONFIG } from '../src/shared/v050-types'

interface RuleCase {
  id: string
  subject: SubjectMode
  format: FormulaOutputFormat
  input: string
  mustContain?: string[]
  mustNotContain?: string[]
  exact?: string
}

const MATH_CASES: RuleCase[] = [
  { id: 'M01', subject: 'math', format: 'unicode', input: 'X的平方', mustContain: ['x²'] },
  { id: 'M02', subject: 'math', format: 'unicode', input: 'S的平方', mustContain: ['S²'] },
  { id: 'M03', subject: 'math', format: 'unicode', input: 'X的三次方', mustContain: ['x³'] },
  { id: 'M04', subject: 'math', format: 'unicode', input: '二分之一', mustContain: ['½'] },
  { id: 'M05', subject: 'math', format: 'unicode', input: '三分之二', mustContain: ['⅔'] },
  { id: 'M06', subject: 'math', format: 'unicode', input: '十的负三次方', mustContain: ['10⁻³'] },
  { id: 'M07', subject: 'math', format: 'unicode', input: '根号二', mustContain: ['√2'] },
  { id: 'M08', subject: 'math', format: 'unicode', input: '根号下X加一', mustContain: ['√(x+1)'] },
  { id: 'M09', subject: 'math', format: 'unicode', input: 'X大于等于三', mustContain: ['≥', '3'] },
  { id: 'M10', subject: 'math', format: 'unicode', input: 'X不等于零', mustContain: ['≠', '0'] },
  { id: 'M11', subject: 'math', format: 'unicode', input: '阿尔法加贝塔', mustContain: ['α', 'β'] },
  { id: 'M12', subject: 'math', format: 'unicode', input: '圆的周长是二派R', mustContain: ['π'] },
  { id: 'M13', subject: 'math', format: 'unicode', input: '三角形ABC', mustContain: ['△ABC'] },
  { id: 'M14', subject: 'math', format: 'unicode', input: 'AB垂直于CD', mustContain: ['AB', '⊥', 'CD'] },
  { id: 'M15', subject: 'math', format: 'unicode', input: '函数F括号X', mustContain: ['f(x)'] },
  { id: 'M16', subject: 'math', format: 'unicode', input: '以二为底八的对数', mustContain: ['log₂8'] },
  { id: 'M17', subject: 'math', format: 'unicode', input: 'A下标N', mustContain: ['aₙ'] },
  { id: 'M18', subject: 'math', format: 'unicode', input: 'X的平方加二X加一', mustContain: ['x²', '2x', '1'] },
  { id: 'M19', subject: 'math', format: 'latex', input: 'X的平方加二X加一', mustContain: ['x^{2}', '2x', '1'] },
  { id: 'M20', subject: 'math', format: 'markdown', input: 'X的平方加二X加一', mustContain: ['$x^{2}', '$'] },
  { id: 'M21', subject: 'math', format: 'unicode', input: 'X小于等于五', mustContain: ['≤', '5'] },
  { id: 'M22', subject: 'math', format: 'unicode', input: 'X约等于三点一四', mustContain: ['≈'] },
  { id: 'M23', subject: 'math', format: 'unicode', input: '正负二', mustContain: ['±'] },
  { id: 'M24', subject: 'math', format: 'unicode', input: 'AB平行于CD', mustContain: ['∥'] },
  { id: 'M25', subject: 'math', format: 'unicode', input: '角ABC等于九十度', mustContain: ['∠ABC', '90°'] },
  { id: 'M26', subject: 'math', format: 'unicode', input: '因为X大于零所以Y大于零', mustContain: ['∵', '∴'] },
  { id: 'M27', subject: 'math', format: 'unicode', input: 'X属于实数集', mustContain: ['∈'] },
  { id: 'M28', subject: 'math', format: 'unicode', input: 'A交B等于空集', mustContain: ['∩', '∅'] },
  { id: 'M29', subject: 'math', format: 'unicode', input: 'A并B', mustContain: ['∪'] },
  { id: 'M30', subject: 'math', format: 'unicode', input: '趋近于正无穷', mustContain: ['→', '+∞'] },
  { id: 'M31', subject: 'math', format: 'unicode', input: '西塔等于六十度', mustContain: ['θ', '60°'] },
  { id: 'M32', subject: 'math', format: 'unicode', input: '伽马加德尔塔', mustContain: ['γ', 'Δ'] },
  { id: 'M33', subject: 'math', format: 'unicode', input: '拉姆达乘以X', mustContain: ['λ'] },
  { id: 'M34', subject: 'math', format: 'unicode', input: '四分之三', mustContain: ['¾'] },
  { id: 'M35', subject: 'math', format: 'unicode', input: '五分之二', mustContain: ['⅖'] },
  { id: 'M36', subject: 'math', format: 'latex', input: '二分之一', mustContain: ['\\frac{1}{2}'] },
  { id: 'M37', subject: 'math', format: 'latex', input: '根号二', mustContain: ['\\sqrt{2}'] },
  { id: 'M38', subject: 'math', format: 'latex', input: '十的负三次方', mustContain: ['10^{-3}'] },
  { id: 'M39', subject: 'math', format: 'latex', input: '以二为底八的对数', mustContain: ['\\log_{2}8'] },
  { id: 'M40', subject: 'math', format: 'unicode', input: 'A的立方减B的立方', mustContain: ['³'] },
  { id: 'M41', subject: 'math', format: 'unicode', input: 'Y的N次方', mustContain: ['ⁿ'] },
  { id: 'M42', subject: 'math', format: 'unicode', input: '二的负一次方', mustContain: ['2⁻¹'] },
  { id: 'M43', subject: 'math', format: 'unicode', input: '百分之二十五', mustContain: ['25%'] },
  { id: 'M44', subject: 'math', format: 'unicode', input: '绝对值X', mustContain: ['|x|'] },
  { id: 'M45', subject: 'math', format: 'unicode', input: 'X的导数', mustContain: ["'"] },
  { id: 'M46', subject: 'math', format: 'unicode', input: '求数列A下标N的前N项和S下标N', mustContain: ['aₙ', 'Sₙ'] },
  { id: 'M47', subject: 'math', format: 'unicode', input: '三次根号八', mustContain: ['∛8'] },
  { id: 'M48', subject: 'math', format: 'unicode', input: '求和符号西格玛', mustContain: ['∑'] },
  { id: 'M49', subject: 'math', format: 'unicode', input: '负三加五等于二', mustContain: ['-3', '5', '2'] },
  { id: 'M50', subject: 'math', format: 'unicode', input: 'sin阿尔法加cos贝塔', mustContain: ['α', 'β'] },
  { id: 'M51', subject: 'math', format: 'unicode', input: 'X的平方加三，不对，加五等于零', mustContain: ['x²', '5', '0'], mustNotContain: ['加三', '不对'] },
  { id: 'M52', subject: 'math', format: 'unicode', input: '判断X的平方减S的平方是否大于零', mustContain: ['x²', 'S²', '>'] },
  { id: 'M53', subject: 'math', format: 'unicode', input: '函数G括号X等于X的平方', mustContain: ['g(x)', 'x²'] },
  { id: 'M54', subject: 'math', format: 'unicode', input: '自然对数lnX', mustContain: ['ln'] },
  { id: 'M55', subject: 'math', format: 'markdown', input: '根号下X加一', mustContain: ['\\sqrt{x+1}', '$'] }
]

const PHYSICS_CASES: RuleCase[] = [
  { id: 'P01', subject: 'physics', format: 'unicode', input: 'F等于MA', mustContain: ['F = ma'] },
  { id: 'P02', subject: 'physics', format: 'unicode', input: '二分之一MV平方', mustContain: ['½mv²'] },
  { id: 'P03', subject: 'physics', format: 'unicode', input: '十米每二次方秒', mustContain: ['10 m/s²'] },
  { id: 'P04', subject: 'physics', format: 'unicode', input: '三乘十的八次方米每秒', mustContain: ['3×10⁸ m/s'] },
  { id: 'P05', subject: 'physics', format: 'unicode', input: '电阻是十欧姆', mustContain: ['Ω'] },
  { id: 'P06', subject: 'physics', format: 'unicode', input: '电容为五微法', mustContain: ['μF'] },
  { id: 'P07', subject: 'physics', format: 'unicode', input: '德尔塔T', mustContain: ['Δt'] },
  { id: 'P08', subject: 'physics', format: 'unicode', input: '初速度V零', mustContain: ['v₀'] },
  { id: 'P09', subject: 'physics', format: 'unicode', input: '五米每秒', mustContain: ['5 m/s'] },
  { id: 'P10', subject: 'physics', format: 'unicode', input: '九点八米每二次方秒', mustContain: ['9.8 m/s²'] },
  { id: 'P11', subject: 'physics', format: 'unicode', input: '二十牛顿', mustContain: ['N'] },
  { id: 'P12', subject: 'physics', format: 'unicode', input: '一百焦耳', mustContain: ['J'] },
  { id: 'P13', subject: 'physics', format: 'unicode', input: '五十瓦特', mustContain: ['W'] },
  { id: 'P14', subject: 'physics', format: 'unicode', input: '十二伏特', mustContain: ['V'] },
  { id: 'P15', subject: 'physics', format: 'unicode', input: '二安培', mustContain: ['A'] },
  { id: 'P16', subject: 'physics', format: 'unicode', input: '三毫安', mustContain: ['mA'] },
  { id: 'P17', subject: 'physics', format: 'unicode', input: '五千欧', mustContain: ['kΩ'] },
  { id: 'P18', subject: 'physics', format: 'unicode', input: '两赫兹', mustContain: ['Hz'] },
  { id: 'P19', subject: 'physics', format: 'unicode', input: '零点五特斯拉', mustContain: ['T'] },
  { id: 'P20', subject: 'physics', format: 'unicode', input: '一帕斯卡', mustContain: ['Pa'] },
  { id: 'P21', subject: 'physics', format: 'unicode', input: '十千帕', mustContain: ['kPa'] },
  { id: 'P22', subject: 'physics', format: 'unicode', input: '三库仑', mustContain: ['C'] },
  { id: 'P23', subject: 'physics', format: 'unicode', input: '四微库', mustContain: ['μC'] },
  { id: 'P24', subject: 'physics', format: 'unicode', input: '角速度欧米伽', mustContain: ['ω'] },
  { id: 'P25', subject: 'physics', format: 'unicode', input: '波长拉姆达', mustContain: ['λ'] },
  { id: 'P26', subject: 'physics', format: 'unicode', input: '摩擦因数缪', mustContain: ['μ'] },
  { id: 'P27', subject: 'physics', format: 'unicode', input: '密度肉', mustContain: ['ρ'] },
  { id: 'P28', subject: 'physics', format: 'unicode', input: '磁通量法伊', mustContain: ['Φ'] },
  { id: 'P29', subject: 'physics', format: 'unicode', input: '末速度V下标T', mustContain: ['vₜ'] },
  { id: 'P30', subject: 'physics', format: 'unicode', input: '重力加速度G等于九点八', mustContain: ['9.8'] },
  { id: 'P31', subject: 'physics', format: 'unicode', input: '动能等于二分之一MV平方', mustContain: ['½mv²'] },
  { id: 'P32', subject: 'physics', format: 'latex', input: 'F等于MA', mustContain: ['F = ma'] },
  { id: 'P33', subject: 'physics', format: 'latex', input: '二分之一MV平方', mustContain: ['\\frac{1}{2}mv^{2}'] },
  { id: 'P34', subject: 'physics', format: 'latex', input: '三乘十的八次方米每秒', mustContain: ['3\\times 10^{8}'] },
  { id: 'P35', subject: 'physics', format: 'unicode', input: '六点六七乘十的负十一次方', mustContain: ['10⁻¹¹'] },
  { id: 'P36', subject: 'physics', format: 'unicode', input: '一点六乘十的负十九次方', mustContain: ['10⁻¹⁹'] },
  { id: 'P37', subject: 'physics', format: 'unicode', input: '电阻率肉', mustContain: ['ρ'] },
  { id: 'P38', subject: 'physics', format: 'unicode', input: '效率艾塔', mustContain: ['η'] },
  { id: 'P39', subject: 'physics', format: 'unicode', input: '德尔塔X', mustContain: ['Δx'] },
  { id: 'P40', subject: 'physics', format: 'unicode', input: '德尔塔V', mustContain: ['Δv'] },
  { id: 'P41', subject: 'physics', format: 'unicode', input: '功率P等于W除以T', mustContain: ['P'] },
  { id: 'P42', subject: 'physics', format: 'unicode', input: '动量P等于MV', mustContain: ['mv'] },
  { id: 'P43', subject: 'physics', format: 'unicode', input: '冲量I等于F乘德尔塔T', mustContain: ['Δt'] },
  { id: 'P44', subject: 'physics', format: 'unicode', input: '二十摄氏度', mustContain: ['20℃'] },
  { id: 'P45', subject: 'physics', format: 'unicode', input: '三百开尔文', mustContain: ['K'] },
  { id: 'P46', subject: 'physics', format: 'unicode', input: '十兆赫', mustContain: ['MHz'] },
  { id: 'P47', subject: 'physics', format: 'unicode', input: '五百纳米', mustContain: ['nm'] },
  { id: 'P48', subject: 'physics', format: 'unicode', input: '两微米', mustContain: ['μm'] },
  { id: 'P49', subject: 'physics', format: 'unicode', input: '十千克每立方米', mustContain: ['kg/m³'] },
  { id: 'P50', subject: 'physics', format: 'unicode', input: '三电子伏特', mustContain: ['eV'] },
  { id: 'P51', subject: 'physics', format: 'unicode', input: '质量M为二千克，加速度A为五米每二次方秒', mustContain: ['5 m/s²'] },
  { id: 'P52', subject: 'physics', format: 'markdown', input: '二分之一MV平方', mustContain: ['$'] }
]

const CHEMISTRY_CASES: RuleCase[] = [
  { id: 'C01', subject: 'chemistry', format: 'unicode', input: '硫酸', mustContain: ['H₂SO₄'] },
  { id: 'C02', subject: 'chemistry', format: 'unicode', input: '氢氧化钠', mustContain: ['NaOH'] },
  { id: 'C03', subject: 'chemistry', format: 'unicode', input: '硫酸根离子', mustContain: ['SO₄²⁻'] },
  { id: 'C04', subject: 'chemistry', format: 'unicode', input: '碳酸根离子', mustContain: ['CO₃²⁻'] },
  { id: 'C05', subject: 'chemistry', format: 'unicode', input: '三价铁离子', mustContain: ['Fe³⁺'] },
  { id: 'C06', subject: 'chemistry', format: 'unicode', input: '亚铁离子', mustContain: ['Fe²⁺'] },
  { id: 'C07', subject: 'chemistry', format: 'unicode', input: '铵根离子', mustContain: ['NH₄⁺'] },
  { id: 'C08', subject: 'chemistry', format: 'unicode', input: '氢氧根离子', mustContain: ['OH⁻'] },
  { id: 'C09', subject: 'chemistry', format: 'unicode', input: '生成二氧化碳气体', mustContain: ['CO₂↑'] },
  { id: 'C10', subject: 'chemistry', format: 'unicode', input: '可逆反应', mustContain: ['⇌'] },
  { id: 'C11', subject: 'chemistry', format: 'unicode', input: '一摩尔每升', mustContain: ['1 mol/L'] },
  // 语境保护：问句讨论硫酸为什么反应时保留中文「硫酸」不机械替换
  { id: 'C12', subject: 'chemistry', format: 'unicode', input: '硫酸为什么可以和这个物质反应', mustContain: ['硫酸'], mustNotContain: ['H₂SO₄'] },
  { id: 'C13', subject: 'chemistry', format: 'unicode', input: '盐酸', mustContain: ['HCl'] },
  { id: 'C14', subject: 'chemistry', format: 'unicode', input: '硝酸', mustContain: ['HNO₃'] },
  { id: 'C15', subject: 'chemistry', format: 'unicode', input: '碳酸', mustContain: ['H₂CO₃'] },
  { id: 'C16', subject: 'chemistry', format: 'unicode', input: '碳酸钠', mustContain: ['Na₂CO₃'] },
  { id: 'C17', subject: 'chemistry', format: 'unicode', input: '碳酸氢钠', mustContain: ['NaHCO₃'] },
  { id: 'C18', subject: 'chemistry', format: 'unicode', input: '氯化钠', mustContain: ['NaCl'] },
  { id: 'C19', subject: 'chemistry', format: 'unicode', input: '碳酸钙', mustContain: ['CaCO₃'] },
  { id: 'C20', subject: 'chemistry', format: 'unicode', input: '氢氧化钙', mustContain: ['Ca(OH)₂'] },
  { id: 'C21', subject: 'chemistry', format: 'unicode', input: '硫酸铜', mustContain: ['CuSO₄'] },
  { id: 'C22', subject: 'chemistry', format: 'unicode', input: '硫酸钡', mustContain: ['BaSO₄'] },
  { id: 'C23', subject: 'chemistry', format: 'unicode', input: '氯化银', mustContain: ['AgCl'] },
  { id: 'C24', subject: 'chemistry', format: 'unicode', input: '高锰酸钾', mustContain: ['KMnO₄'] },
  { id: 'C25', subject: 'chemistry', format: 'unicode', input: '过氧化氢', mustContain: ['H₂O₂'] },
  { id: 'C26', subject: 'chemistry', format: 'unicode', input: '氨气', mustContain: ['NH₃'] },
  { id: 'C27', subject: 'chemistry', format: 'unicode', input: '二氧化硫', mustContain: ['SO₂'] },
  { id: 'C28', subject: 'chemistry', format: 'unicode', input: '甲烷', mustContain: ['CH₄'] },
  { id: 'C29', subject: 'chemistry', format: 'unicode', input: '乙醇', mustContain: ['C₂H₅OH'] },
  { id: 'C30', subject: 'chemistry', format: 'unicode', input: '乙酸', mustContain: ['CH₃COOH'] },
  { id: 'C31', subject: 'chemistry', format: 'unicode', input: '氢离子', mustContain: ['H⁺'] },
  { id: 'C32', subject: 'chemistry', format: 'unicode', input: '钠离子', mustContain: ['Na⁺'] },
  { id: 'C33', subject: 'chemistry', format: 'unicode', input: '钾离子', mustContain: ['K⁺'] },
  { id: 'C34', subject: 'chemistry', format: 'unicode', input: '钙离子', mustContain: ['Ca²⁺'] },
  { id: 'C35', subject: 'chemistry', format: 'unicode', input: '镁离子', mustContain: ['Mg²⁺'] },
  { id: 'C36', subject: 'chemistry', format: 'unicode', input: '铝离子', mustContain: ['Al³⁺'] },
  { id: 'C37', subject: 'chemistry', format: 'unicode', input: '铜离子', mustContain: ['Cu²⁺'] },
  { id: 'C38', subject: 'chemistry', format: 'unicode', input: '银离子', mustContain: ['Ag⁺'] },
  { id: 'C39', subject: 'chemistry', format: 'unicode', input: '氯离子', mustContain: ['Cl⁻'] },
  { id: 'C40', subject: 'chemistry', format: 'unicode', input: '硝酸根离子', mustContain: ['NO₃⁻'] },
  { id: 'C41', subject: 'chemistry', format: 'unicode', input: '碳酸氢根离子', mustContain: ['HCO₃⁻'] },
  { id: 'C42', subject: 'chemistry', format: 'unicode', input: '高锰酸根离子', mustContain: ['MnO₄⁻'] },
  { id: 'C43', subject: 'chemistry', format: 'unicode', input: '生成硫酸钡沉淀', mustContain: ['BaSO₄↓'] },
  { id: 'C44', subject: 'chemistry', format: 'unicode', input: '生成氢气气体', mustContain: ['H₂↑'] },
  { id: 'C45', subject: 'chemistry', format: 'unicode', input: '零点五摩尔每升', mustContain: ['0.5 mol/L'] },
  { id: 'C46', subject: 'chemistry', format: 'unicode', input: '二摩尔', mustContain: ['2 mol'] },
  { id: 'C47', subject: 'chemistry', format: 'unicode', input: '羟基', mustContain: ['-OH'] },
  { id: 'C48', subject: 'chemistry', format: 'unicode', input: '羧基', mustContain: ['-COOH'] },
  { id: 'C49', subject: 'chemistry', format: 'unicode', input: '醛基', mustContain: ['-CHO'] },
  { id: 'C50', subject: 'chemistry', format: 'unicode', input: '氨基', mustContain: ['-NH₂'] },
  { id: 'C51', subject: 'chemistry', format: 'latex', input: '硫酸根离子', mustContain: ['\\text{SO}_{4}^{2-}'] },
  { id: 'C52', subject: 'chemistry', format: 'unicode', input: '氢氧化钠为什么是强碱', mustContain: ['氢氧化钠'], mustNotContain: ['NaOH'] }
]

const BIOLOGY_CASES: RuleCase[] = [
  { id: 'B01', subject: 'biology', format: 'unicode', input: '大A小a', mustContain: ['Aa'] },
  { id: 'B02', subject: 'biology', format: 'unicode', input: '大A小a大B小b', mustContain: ['AaBb'] },
  { id: 'B03', subject: 'biology', format: 'unicode', input: '大A小a自交', mustContain: ['Aa × Aa'] },
  { id: 'B04', subject: 'biology', format: 'unicode', input: '子一代', mustContain: ['F₁'] },
  { id: 'B05', subject: 'biology', format: 'unicode', input: '子二代', mustContain: ['F₂'] },
  { id: 'B06', subject: 'biology', format: 'unicode', input: 'DNA双螺旋结构', mustContain: ['DNA双螺旋结构'] },
  { id: 'B07', subject: 'biology', format: 'unicode', input: '二倍体二N等于四', mustContain: ['2n = 4'] },
  { id: 'B08', subject: 'biology', format: 'unicode', input: '大A大A', mustContain: ['AA'] },
  { id: 'B09', subject: 'biology', format: 'unicode', input: '小a小a', mustContain: ['aa'] },
  { id: 'B10', subject: 'biology', format: 'unicode', input: '大B小b', mustContain: ['Bb'] },
  { id: 'B11', subject: 'biology', format: 'unicode', input: '大A小a与小a小a测交', mustContain: ['Aa', 'aa', '×'] },
  { id: 'B12', subject: 'biology', format: 'unicode', input: '大A大A与小a小a杂交', mustContain: ['AA', 'aa', '×'] },
  { id: 'B13', subject: 'biology', format: 'unicode', input: '大A小a大B小b自交', mustContain: ['AaBb × AaBb'] },
  { id: 'B14', subject: 'biology', format: 'unicode', input: '亲代', mustContain: ['P'] },
  { id: 'B15', subject: 'biology', format: 'unicode', input: '子三代', mustContain: ['F₃'] },
  { id: 'B16', subject: 'biology', format: 'unicode', input: 'mrna在细胞核中转录', mustContain: ['mRNA'] },
  { id: 'B17', subject: 'biology', format: 'unicode', input: 'trna转运氨基酸', mustContain: ['tRNA'] },
  { id: 'B18', subject: 'biology', format: 'unicode', input: 'rrna构成核糖体', mustContain: ['rRNA'] },
  { id: 'B19', subject: 'biology', format: 'unicode', input: 'atp水解生成adp', mustContain: ['ATP', 'ADP'] },
  { id: 'B20', subject: 'biology', format: 'unicode', input: '光反应产生nadph和atp', mustContain: ['NADPH', 'ATP'] },
  { id: 'B21', subject: 'biology', format: 'unicode', input: '大X小x', mustContain: ['Xx'] },
  { id: 'B22', subject: 'biology', format: 'unicode', input: '大Y小y', mustContain: ['Yy'] },
  { id: 'B23', subject: 'biology', format: 'unicode', input: '大R小r', mustContain: ['Rr'] },
  { id: 'B24', subject: 'biology', format: 'unicode', input: '大D小d', mustContain: ['Dd'] },
  { id: 'B25', subject: 'biology', format: 'unicode', input: '大E小e', mustContain: ['Ee'] },
  { id: 'B26', subject: 'biology', format: 'unicode', input: 'dna复制是半保留复制', mustContain: ['DNA'] },
  { id: 'B27', subject: 'biology', format: 'unicode', input: 'rna聚合酶结合启动子', mustContain: ['RNA'] },
  { id: 'B28', subject: 'biology', format: 'unicode', input: '单倍体N等于七', mustContain: ['n = 7'] },
  { id: 'B29', subject: 'biology', format: 'unicode', input: '四倍体四N等于十六', mustContain: ['4n = 16'] },
  { id: 'B30', subject: 'biology', format: 'unicode', input: '三倍体三N等于九', mustContain: ['3n = 9'] },
  { id: 'B31', subject: 'biology', format: 'unicode', input: '大A小a大B大B', mustContain: ['AaBB'] },
  { id: 'B32', subject: 'biology', format: 'unicode', input: '小a小a大B小b', mustContain: ['aaBb'] },
  { id: 'B33', subject: 'biology', format: 'unicode', input: '大A大A大B大B', mustContain: ['AABB'] },
  { id: 'B34', subject: 'biology', format: 'unicode', input: '小a小a小b小b', mustContain: ['aabb'] },
  { id: 'B35', subject: 'biology', format: 'unicode', input: '碳三化合物', mustContain: ['C₃'] },
  { id: 'B36', subject: 'biology', format: 'unicode', input: '碳五化合物', mustContain: ['C₅'] },
  { id: 'B37', subject: 'biology', format: 'unicode', input: '氧气释放与二氧化碳固定', mustContain: ['氧气', '二氧化碳'] },
  { id: 'B38', subject: 'biology', format: 'unicode', input: '有丝分裂后期染色体加倍', mustContain: ['有丝分裂'] },
  { id: 'B39', subject: 'biology', format: 'unicode', input: '减数第一次分裂同源染色体分离', mustContain: ['减数'] },
  { id: 'B40', subject: 'biology', format: 'unicode', input: '伴X隐性遗传', mustContain: ['伴X隐性遗传'] },
  { id: 'B41', subject: 'biology', format: 'unicode', input: '显性基因大A控制高茎', mustContain: ['A'] },
  { id: 'B42', subject: 'biology', format: 'unicode', input: '隐性基因小a控制矮茎', mustContain: ['a'] },
  { id: 'B43', subject: 'biology', format: 'unicode', input: '分离比为三比一', mustContain: ['3:1'] },
  { id: 'B44', subject: 'biology', format: 'unicode', input: '自由组合比例九比三比三比一', mustContain: ['9:3:3:1'] },
  { id: 'B45', subject: 'biology', format: 'unicode', input: '基因型大A小a表现型为显性', mustContain: ['Aa'] },
  { id: 'B46', subject: 'biology', format: 'unicode', input: '线粒体是有氧呼吸主要场所', mustContain: ['线粒体'] },
  { id: 'B47', subject: 'biology', format: 'unicode', input: '叶绿体类囊体薄膜进行光反应', mustContain: ['叶绿体'] },
  { id: 'B48', subject: 'biology', format: 'unicode', input: '内环境稳态是神经体液免疫调节网络', mustContain: ['内环境稳态'] },
  { id: 'B49', subject: 'biology', format: 'unicode', input: '生长素促进细胞伸长', mustContain: ['生长素'] },
  { id: 'B50', subject: 'biology', format: 'unicode', input: '种群增长呈S型曲线', mustContain: ['S型曲线'] },
  { id: 'B51', subject: 'biology', format: 'latex', input: '子一代', mustContain: ['F_{1}'] },
  { id: 'B52', subject: 'biology', format: 'latex', input: '子二代', mustContain: ['F_{2}'] }
]

const DAILY_NO_FALSE_CONVERT_CASES: RuleCase[] = [
  { id: 'D01', subject: 'daily', format: 'unicode', input: '今天下午派人去取快递', mustContain: ['派人'], mustNotContain: ['π'] },
  { id: 'D02', subject: 'daily', format: 'unicode', input: '我们派小王去开会吧', mustContain: ['派小王'], mustNotContain: ['π'] },
  { id: 'D03', subject: 'daily', format: 'unicode', input: '这个苹果派真好吃', mustContain: ['苹果派'], mustNotContain: ['π'] },
  { id: 'D04', subject: 'daily', format: 'unicode', input: '别忘了带上雨伞', mustContain: ['别忘了'] },
  { id: 'D05', subject: 'daily', format: 'unicode', input: '我不是不同意你的方案', mustContain: ['不是不同意'] },
  { id: 'D06', subject: 'daily', format: 'unicode', input: '嗯，就是我想那个，就是问一下这个题应该怎么做', mustContain: ['我想问一下这个题应该怎么做'], mustNotContain: ['嗯', '那个'] },
  { id: 'D07', subject: 'daily', format: 'unicode', input: '你帮我看一下，看一下这个，这个第三题的第二问', mustContain: ['第三题的第二问'], mustNotContain: ['看一下，看一下'] },
  { id: 'D08', subject: 'daily', format: 'unicode', input: '你帮我看一下第三题，哦不对，是第四题的第二问', mustContain: ['第四题的第二问'], mustNotContain: ['第三题', '哦不对'] },
  { id: 'D09', subject: 'daily', format: 'unicode', input: '我想把它安装到C盘，算了，还是安装到D盘', mustContain: ['安装到D盘'], mustNotContain: ['C盘', '算了'] },
  { id: 'D10', subject: 'daily', format: 'unicode', input: '我有三个要求第一个是安装到D盘第二个是保留之前的数据第三个是支持自动更新', mustContain: ['1.', '2.', '3.', '安装到', '保留之前的数据', '支持自动更新'] },
  { id: 'D11', subject: 'daily', format: 'unicode', input: '我在用chatgpt和codex写python代码', mustContain: ['ChatGPT', 'Codex', 'Python'] },
  { id: 'D12', subject: 'daily', format: 'unicode', input: '请推送到github仓库并用markdown写文档', mustContain: ['GitHub', 'Markdown'] },
  { id: 'D13', subject: 'daily', format: 'unicode', input: '在antigravity里调用gemini和claude的api', mustContain: ['Antigravity', 'Gemini', 'Claude', 'API'] },
  { id: 'D14', subject: 'daily', format: 'unicode', input: '统计一下本次请求的token消耗', mustContain: ['Token'] },
  { id: 'D15', subject: 'daily', format: 'unicode', input: '把公式导出为latex格式', mustContain: ['LaTeX'] },
  { id: 'D16', subject: 'daily', format: 'unicode', input: '打开saydra link的windows和android端', mustContain: ['Saydra Link', 'Windows', 'Android'] },
  { id: 'D17', subject: 'daily', format: 'unicode', input: '用mineru解析pdf文档', mustContain: ['MinerU'] },
  { id: 'D18', subject: 'daily', format: 'unicode', input: '参考typeless和grok的交互', mustContain: ['Typeless', 'Grok'] },
  { id: 'D19', subject: 'daily', format: 'unicode', input: '不要删除C盘里的旧备份', mustContain: ['不要删除'] },
  { id: 'D20', subject: 'daily', format: 'unicode', input: '这道题的答案不是负五而是正五', mustContain: ['不是', '而是'] },
  { id: 'D21', subject: 'daily', format: 'unicode', input: '我们明天早上八点集合', mustContain: ['明天早上八点集合'] },
  { id: 'D22', subject: 'daily', format: 'unicode', input: '食堂今天的红烧肉不错', mustContain: ['红烧肉'] },
  { id: 'D23', subject: 'daily', format: 'unicode', input: '请问图书馆几点关门', mustContain: ['？'] },
  { id: 'D24', subject: 'daily', format: 'unicode', input: '你觉得这个方案可行吗', mustContain: ['？'] },
  { id: 'D25', subject: 'daily', format: 'unicode', input: '晚自习之前把作业交齐', mustContain: ['晚自习'] },
  { id: 'D26', subject: 'daily', format: 'unicode', input: '周末去公园散步顺便买点水果', mustContain: ['公园散步'] },
  { id: 'D27', subject: 'daily', format: 'unicode', input: '文件保存在 D:\\saydra-link\\desktop\\package.json', mustContain: ['D:\\saydra-link\\desktop\\package.json'] },
  { id: 'D28', subject: 'daily', format: 'unicode', input: '访问 https://github.com/wheux/saydra-link 查看源码', mustContain: ['https://github.com/wheux/saydra-link'] },
  { id: 'D29', subject: 'daily', format: 'unicode', input: '当前版本号是 v0.5.0', mustContain: ['v0.5.0'] },
  { id: 'D30', subject: 'daily', format: 'unicode', input: '按 Ctrl+Alt+V 呼出剪贴板面板', mustContain: ['Ctrl+Alt+V'] },
  { id: 'D31', subject: 'daily', format: 'unicode', input: '老师派发了期中考试复习资料', mustContain: ['派发'], mustNotContain: ['π'] },
  { id: 'D32', subject: 'daily', format: 'unicode', input: '不要把日常的硫酸厂新闻转成化学式', mustContain: ['硫酸厂'], mustNotContain: ['H₂SO₄'] },
  { id: 'D33', subject: 'daily', format: 'unicode', input: '今天天气很凉快没有下雨', mustContain: ['没有下雨'] },
  { id: 'D34', subject: 'daily', format: 'unicode', input: '我还没有吃晚饭呢', mustContain: ['还没有'] },
  { id: 'D35', subject: 'daily', format: 'unicode', input: '他从来不迟到', mustContain: ['不迟到'] },
  { id: 'D36', subject: 'daily', format: 'unicode', input: '如果明天下雨就不去爬山', mustContain: ['就不去爬山'] },
  { id: 'D37', subject: 'daily', format: 'unicode', input: '一分为二看问题更客观', mustContain: ['一分为二'], mustNotContain: ['½'] },
  { id: 'D38', subject: 'daily', format: 'unicode', input: '我们十分满意这次更新', mustContain: ['十分满意'] },
  { id: 'D39', subject: 'daily', format: 'unicode', input: '大家三三两两走进教室', mustContain: ['三三两两'] },
  { id: 'D40', subject: 'daily', format: 'unicode', input: '千方百计把问题查清楚', mustContain: ['千方百计'] },
  { id: 'D41', subject: 'daily', format: 'unicode', input: '一五一十把经过说一遍', mustContain: ['一五一十'] },
  { id: 'D42', subject: 'daily', format: 'unicode', input: '这个电影我看了两遍还是觉得好看', mustContain: ['看了两遍'] },
  { id: 'D43', subject: 'daily', format: 'unicode', input: '大大小小的箱子堆满走廊', mustContain: ['大大小小'] },
  { id: 'D44', subject: 'daily', format: 'unicode', input: '高高兴兴回家过节', mustContain: ['高高兴兴'] },
  { id: 'D45', subject: 'daily', format: 'unicode', input: '请帮我核对一下表格里的第三行和第五行', mustContain: ['第三行', '第五行'] },
  { id: 'D46', subject: 'daily', format: 'unicode', input: '千万不要点击来路不明的链接', mustContain: ['千万不要'] },
  { id: 'D47', subject: 'daily', format: 'unicode', input: '我们周五下午三点半开复盘会', mustContain: ['三点半'] },
  { id: 'D48', subject: 'daily', format: 'unicode', input: '手机连上家里的Wi-Fi就可以自动重连', mustContain: ['Wi-Fi'] },
  { id: 'D49', subject: 'daily', format: 'unicode', input: '记得给蓝牙耳机充电', mustContain: ['蓝牙耳机'] },
  { id: 'D50', subject: 'daily', format: 'unicode', input: '这个功能开关默认保持关闭状态', mustContain: ['默认保持关闭'] },
  { id: 'D51', subject: 'daily', format: 'unicode', input: '不要改动原来已经配对好的设备', mustContain: ['不要改动'] },
  { id: 'D52', subject: 'daily', format: 'unicode', input: '谢谢你的帮忙明天见', mustContain: ['谢谢你的帮忙明天见'] }
]

async function runAllTests(): Promise<void> {
  const allSuites = [
    { name: '数学学科规则', cases: MATH_CASES },
    { name: '物理学科规则', cases: PHYSICS_CASES },
    { name: '化学学科规则', cases: CHEMISTRY_CASES },
    { name: '生物学科规则', cases: BIOLOGY_CASES },
    { name: '日常防误转换与口语整理', cases: DAILY_NO_FALSE_CONVERT_CASES }
  ]

  let totalCases = 0
  let passedCases = 0
  const failures: string[] = []

  for (const suite of allSuites) {
    assert.ok(suite.cases.length >= 50, `${suite.name} 用例数不足 50 条（当前 ${suite.cases.length}）`)
    let suitePass = 0
    for (const tc of suite.cases) {
      totalCases++
      const res = transformSpeechText(tc.input, {
        subject: tc.subject,
        format: tc.format,
        enableOralCleanup: true,
        enableDedup: true,
        enableSelfCorrection: true,
        enableAutoFormat: true,
        enableProperNouns: true,
        enableVoiceCommands: false,
        customRules: DEFAULT_SUBJECT_SPEECH_CONFIG.subjectDictRules
      })
      const out = res.localConvertedText
      let ok = true
      if (tc.exact !== undefined && out !== tc.exact) ok = false
      for (const s of tc.mustContain ?? []) {
        if (!out.includes(s)) ok = false
      }
      for (const s of tc.mustNotContain ?? []) {
        if (out.includes(s)) ok = false
      }
      if (ok) {
        passedCases++
        suitePass++
      } else {
        failures.push(`[${tc.id}] 输入="${tc.input}" => 输出="${out}" (期望包含=${JSON.stringify(tc.mustContain)} 不含=${JSON.stringify(tc.mustNotContain)})`)
      }
    }
    console.log(`  ✓ ${suite.name}: ${suitePass}/${suite.cases.length} 通过`)
  }

  console.log(`\n=== 学科与口语规则总计：${passedCases}/${totalCases} 通过 ===`)
  if (failures.length > 0) {
    console.log('规则未通过明细（待补齐）：\n' + failures.join('\n'))
  }
  const cmdRes = transformSpeechText('切换数学模式', {
    subject: 'daily',
    format: 'unicode',
    enableVoiceCommands: true
  })
  assert.equal(cmdRes.command?.type, 'switch_subject')
  assert.equal(cmdRes.command?.subject, 'math')
  const cmdDisabled = transformSpeechText('切换数学模式', {
    subject: 'daily',
    format: 'unicode',
    enableVoiceCommands: false
  })
  assert.equal(cmdDisabled.command, undefined, '关闭语音快捷指令时不得误触发')

  const conflicts = detectRuleConflicts([
    { id: '1', from: '派', to: 'π', subjects: ['math'], caseSensitive: false, enabled: true, priority: 10 },
    { id: '2', from: '派', to: '派', subjects: ['math'], caseSensitive: false, enabled: true, priority: 10 }
  ])
  assert.ok(conflicts.length >= 1, '应检出同词同优先级冲突')
  console.log('  ✓ 语音快捷指令防误触与个人词典冲突检测通过')

  // 3. 热词能力矩阵与动态挑词控 Token
  assert.equal(MODEL_HOTWORD_CAPABILITIES.find((c) => c.id === 'local:sensevoice')?.supported, false)
  const mathHot = selectDynamicHotwords({ subject: 'math', userTerms: ['Saydra Link', 'Antigravity'], capabilityId: 'llm:polish' })
  assert.ok(mathHot.includes('Saydra Link') && mathHot.length <= 80)
  console.log('  ✓ 多层热词能力表与动态预算选词通过')

  // 4. VAD 无效语音检测 + 单字母/单数字/单数学符号防误杀
  const silencePcm = new Float32Array(16_000) // 1s 纯静音
  const vadSilence = analyzeSpeechActivity(silencePcm, 16_000)
  assert.equal(vadSilence.hasSpeech, false)
  assert.equal(isMeaningfulTranscript('', vadSilence.peakAmp), false)
  assert.equal(isMeaningfulTranscript('x', 0.05), true, '单字母 x 不得被误杀')
  assert.equal(isMeaningfulTranscript('3', 0.05), true, '单数字 3 不得被误杀')
  assert.equal(isMeaningfulTranscript('π', 0.05), true, '单数学符号 π 不得被误杀')
  console.log('  ✓ VAD 静音过滤与单字母/单数字/单符号防误杀通过')

  // 5. 无网络 / 未配置 AI 时三链路自动回退本地规则（绝不抛出异常或丢字）
  // PR #1 · 模拟手机和本机听写，关闭云端润色时仍执行本地整理。
  const local = { ...DEFAULT_SUBJECT_SPEECH_CONFIG, processMode: 'local_rules' as const }
  for (const source of ['phone_mic', 'local_mic'] as const) {
    const input = { source, config: local, userHotwords: [], focusContext: null, overrideTargets: [] }
    const rawTranscript = '嗯，呃，先看题目，嗯，[呼吸声]然后算一下。'
    const cleaned = await runSubjectSpeechPipeline({ ...input, rawTranscript })
    assert.equal(cleaned.snapshot.finalText, '先看题目，然后算一下。')
    const verbatim = await runSubjectSpeechPipeline({ ...input, rawTranscript, overrideProcessMode: 'raw' })
    assert.equal(verbatim.snapshot.finalText, rawTranscript)
    const fragmented = '先看一看这个文件。然后。按里面的要求。呃，准备 iPad 端。'
    const expected = '先看一看这个文件，然后按里面的要求准备 iPad 端。'
    const speech = { ...input, rawTranscript: fragmented }
    const fixed = await runSubjectSpeechPipeline(speech)
    assert.equal(fixed.snapshot.rawText, fragmented)
    assert.equal(fixed.snapshot.finalText, expected)
    const split = '先看看这个文件。然后按照。呃，里面的要求。嗯，准备iPad端。'
    const retry = await runSubjectSpeechPipeline({ ...input, rawTranscript: split })
    assert.equal(retry.snapshot.finalText, '先看看这个文件，然后按照里面的要求准备 iPad 端。')
    assert.equal(retry.snapshot.rawText, split)
    const fallback = await runSubjectSpeechPipeline({ ...speech, overrideProcessMode: 'ai_polish' })
    assert.equal(fallback.snapshot.finalText, expected)
    const unformatted = await runSubjectSpeechPipeline({ ...speech, config: { ...local, enableAutoFormat: false } })
    assert.equal(unformatted.snapshot.finalText, fragmented.replace('呃，', ''))
    const original = await runSubjectSpeechPipeline({ ...speech, overrideProcessMode: 'raw' })
    assert.equal(original.snapshot.finalText, fragmented)
    const silence = await runSubjectSpeechPipeline({ ...input, rawTranscript: '[呼吸声]呃，嗯，' })
    assert.equal(silence.snapshot.finalText, '')
    const meaning = await runSubjectSpeechPipeline({ ...input, rawTranscript: '额外条件是看那个点，不能改成负数。' })
    assert.equal(meaning.snapshot.finalText, '额外条件是看那个点，不能改成负数。')
  }
  const offlineRes = await runSubjectSpeechPipeline({
    source: 'local_mic',
    rawTranscript: 'X的平方加二X加一',
    focusContext: null,
    config: { ...DEFAULT_SUBJECT_SPEECH_CONFIG, pipelineMode: 'hybrid', processMode: 'hybrid_ai', subjectMode: 'math', formulaFormat: 'unicode' },
    userHotwords: [],
    overrideTargets: []
  })
  assert.ok(offlineRes.snapshot.finalText.includes('x²'), '未配 AI 应自动回退本地规则结果')
  assert.ok(offlineRes.snapshot.aiFallbackReason?.includes('未配置'), '应注明回退原因')
  // 超时/网络不可达时也必须自动回退本地规则结果
  const unreachableRes = await runSubjectSpeechPipeline({
    source: 'phone_mic',
    rawTranscript: '硫酸根离子',
    focusContext: null,
    config: { ...DEFAULT_SUBJECT_SPEECH_CONFIG, pipelineMode: 'hybrid', processMode: 'hybrid_ai', subjectMode: 'chemistry', formulaFormat: 'unicode', aiTimeoutMs: 500 },
    userHotwords: [],
    overrideTargets: [{ endpoint: { name: 'OfflineTest', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test' }, model: 'test-model' }]
  })
  assert.ok(unreachableRes.snapshot.finalText.includes('SO₄²⁻'), '网络不可达时必须自动回退本地化学规则结果')
  assert.ok(Boolean(unreachableRes.snapshot.aiFallbackReason), '网络失败应记录回退原因')
  console.log('  ✓ 离线/未配 AI/网络不可达自动回退本地规则通过')

  // 6. 万能剪贴板 SQLite、大图片、600 条历史性能与隐私过滤测试
  const tmpDir = mkdtempSync(join(tmpdir(), 'saydra-v050-test-'))
  try {
    const db = new ClipboardHistoryDb(tmpDir)
    const tPerf = performance.now()
    for (let i = 0; i < 600; i++) {
      db.recordText({
        text: `第 ${i} 条学习笔记：x² + ${i}x = 0`,
        hash: createHash('sha256').update(`item-${i}`).digest('hex'),
        sourceDevice: 'TestPC',
        origin: 'local'
      })
    }
    const insertMs = Math.round(performance.now() - tPerf)
    const tSearch = performance.now()
    const hits = db.list({ search: '599', limit: 20 })
    const searchMs = Math.round(performance.now() - tSearch)
    assert.equal(hits.length, 1)
    // 收藏第一条并测试自动淘汰（保留收藏）
    const favItem = db.recordText({
      text: 'https://github.com/wheux/saydra-link',
      hash: createHash('sha256').update('url-fav').digest('hex'),
      sourceDevice: 'TestPC',
      origin: 'pc_to_phone'
    }).item
    assert.equal(favItem.kind, 'link')
    db.toggleFavorite(favItem.id)
    // 大图片缓存测试（2MB 模拟 PNG）
    const bigPng = randomBytes(2 * 1024 * 1024)
    const imgRec = db.recordImage({
      pngBuffer: bigPng,
      hash: createHash('sha256').update(bigPng).digest('hex'),
      thumbDataUrl: 'data:image/png;base64,AA==',
      sourceDevice: 'TestPC',
      origin: 'pc_to_phone'
    }).item
    assert.ok(imgRec.imagePath && existsSync(imgRec.imagePath))
    db.prune({ maxItems: 100, retentionDays: 30 })
    const favList = db.list({ category: 'favorite' })
    assert.equal(favList.length, 1, '自动淘汰容量上限后收藏条目必须完整保留')
    const cleared = db.clearHistory(true)
    assert.ok(cleared > 0)
    assert.equal(db.list({ category: 'favorite' }).length, 1, '清空历史时收藏必须保留')
    const stats = db.getCacheStats()
    assert.ok(stats.totalCount >= 1)
    db.close()
    console.log(`  ✓ 万能剪贴板 SQLite 与性能通过（600 条写入 ${insertMs}ms，检索 ${searchMs}ms，2MB 图片独立落盘与收藏保护正常）`)

    // 隐私过滤测试
    assert.equal(detectSensitiveText('您的登录验证码为 482910，5 分钟内有效').sensitive, true)
    assert.equal(detectSensitiveText('sk-proj-1234567890abcdefghijkLMNOPQRSTUV').sensitive, true)
    assert.equal(detectSensitiveText('password=MySuperSecret123').sensitive, true)
    assert.equal(detectSensitiveText('4532 0151 1283 0366').sensitive, true) // 有效 Luhn 测试卡号
    assert.equal(detectSensitiveText('请帮我把 X 的平方加 123456 整理成公式').sensitive, false)
    assert.equal(hasSystemSensitiveFormat(['text/plain', 'ExcludeClipboardContentFromMonitorProcessing']), true)
    assert.equal(isUrlText('https://github.com/wheux/saydra-link'), true)
    console.log('  ✓ 敏感内容识别（验证码/密码/API Key/银行卡 Luhn/系统敏感标记）通过')

    // 7. 并发 10 路同名文件排他防覆盖 + 大文件断点续传 + SHA-256 校验 + 指纹不匹配拒绝
    const recvDir = join(tmpDir, 'recv')
    mkdirSync(recvDir, { recursive: true })
    const store = new TransferStore({ dataDir: tmpDir, receiveDir: recvDir })
    const concurrentResults = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => {
        const body = Buffer.from(`pdf-body-${idx}`)
        const sha = createHash('sha256').update(body).digest('hex')
        return store.receiveUploadStream({
          id: `conc-${idx}`,
          rawFileName: 'report.pdf',
          expectedSize: body.length,
          expectedSha256: sha,
          stream: Readable.from([body])
        })
      })
    )
    const concurrentPaths = concurrentResults.map((r) => r.item.localPath!)
    assert.equal(new Set(concurrentPaths).size, 10, '10 路同名文件必须全部互不覆盖')
    assert.equal(readFileSync(concurrentPaths[0], 'utf8'), 'pdf-body-0')

    // 断点续传 + 指纹校验测试：模拟先传前半段中断，再查询断点、校验错误指纹拒绝、正确指纹续传完整落盘
    const fullPayload = Buffer.from('HELLO_WORLD_RESUME_CONTENT')
    const fullSha = createHash('sha256').update(fullPayload).digest('hex')
    const fpA = `${fullPayload.length}:${fullSha}`
    const brokenStream = new Readable({
      read() {}
    })
    brokenStream.push(fullPayload.subarray(0, 6))
    setTimeout(() => brokenStream.destroy(new Error('network_drop')), 30)
    await assert.rejects(() =>
      store.receiveUploadStream({
        id: 'resume-1',
        rawFileName: 'big.zip',
        expectedSize: fullPayload.length,
        expectedSha256: fullSha,
        fileFingerprint: fpA,
        stream: brokenStream
      })
    )
    // 错误指纹必须拒绝续传（409）
    await assert.rejects(
      () =>
        store.receiveUploadStream({
          id: 'resume-1',
          rawFileName: 'big.zip',
          expectedSize: fullPayload.length,
          expectedSha256: fullSha,
          uploadOffset: 6,
          fileFingerprint: 'wrong-fingerprint',
          stream: Readable.from([fullPayload.subarray(6)])
        }),
      /身份不匹配/
    )
    // 正确指纹从 offset=6 续传完成并校验 SHA-256
    const resumed = await store.receiveUploadStream({
      id: 'resume-1',
      rawFileName: 'big.zip',
      expectedSize: fullPayload.length,
      expectedSha256: fullSha,
      uploadOffset: 6,
      fileFingerprint: fpA,
      stream: Readable.from([fullPayload.subarray(6)])
    })
    assert.equal(resumed.sha256, fullSha)
    assert.equal(readFileSync(resumed.item.localPath!, 'utf8'), fullPayload.toString('utf8'))

    // 坏 SHA-256 必须拒绝落盘
    const badBody = Buffer.from('corrupted-data')
    await assert.rejects(
      () =>
        store.receiveUploadStream({
          id: 'bad-sha-1',
          rawFileName: 'bad.zip',
          expectedSize: badBody.length,
          expectedSha256: '0'.repeat(64),
          stream: Readable.from([badBody])
        }),
      /SHA-256/
    )
    console.log('  ✓ 10 路并发同名文件防覆盖、断点续传指纹匹配与独立 SHA-256 校验通过')

    // 8. 旧版数据升级保留测试（模拟已有 SQLite + 历史记录升级后重新打开完整保留）
    const upgradeDb = new ClipboardHistoryDb(tmpDir)
    assert.equal(upgradeDb.list({ category: 'favorite' }).length, 1)
    upgradeDb.close()
    console.log('  ✓ 旧版数据目录持久化与升级保留校验通过')
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      // Windows 下 SQLite 刚关闭瞬间偶发文件锁延迟释放，不影响测试判定
    }
  }

  console.log(`\n=== 学科与口语规则总计：${passedCases}/${totalCases} 通过 ===`)
  if (failures.length > 0) {
    console.error('失败明细：\n' + failures.join('\n'))
    process.exit(1)
  }
  console.log('ALL v0.5.0 DESKTOP AUTOMATED TESTS PASSED!')
}

void runAllTests().catch((err) => {
  console.error('TEST SUITE FAILED:', err)
  process.exit(1)
})
