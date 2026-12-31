// 同步或校验 Windows 与 Android 双端共享学科规则库（Single Source of Truth: shared-rules/subject-rules.json）
// 用法：
//   tsx scripts/sync-rules.ts          -> 将 shared-rules/subject-rules.json 同步拷贝至 Android assets
//   tsx scripts/sync-rules.ts --check  -> CI 严格一致性校验（字节级 SHA-256 与 JSON 结构检查）
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..', '..')
const sourceFile = resolve(repoRoot, 'shared-rules', 'subject-rules.json')
const androidTargetFile = resolve(repoRoot, 'android', 'app', 'src', 'main', 'assets', 'rules', 'subject-rules.json')

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function validateRulesJson(path: string): void {
  const raw = readFileSync(path, 'utf8')
  const parsed = JSON.parse(raw) as Record<string, unknown>
  const requiredKeys = ['properNouns', 'greekLetters', 'chemistryIons', 'chemistryCompounds', 'biologyTerms']
  for (const key of requiredKeys) {
    if (!(key in parsed)) {
      throw new Error(`subject-rules.json 缺少必需字段: ${key}`)
    }
  }
}

function main(): void {
  const checkOnly = process.argv.includes('--check')
  if (!existsSync(sourceFile)) {
    throw new Error(`找不到权威共享规则文件: ${sourceFile}`)
  }
  validateRulesJson(sourceFile)

  if (checkOnly) {
    if (!existsSync(androidTargetFile)) {
      throw new Error(`找不到 Android 规则副本: ${androidTargetFile}（请先运行 npm run sync:rules）`)
    }
    const srcHash = sha256File(sourceFile)
    const dstHash = sha256File(androidTargetFile)
    if (srcHash !== dstHash) {
      throw new Error(
        `双端学科规则文件不一致！\n  shared-rules SHA-256: ${srcHash}\n  android/assets SHA-256: ${dstHash}\n请运行 npm run sync:rules 同步。`
      )
    }
    console.log(`[sync-rules] 双端 subject-rules.json 一致性校验通过 (sha256=${srcHash.slice(0, 16)}...)`)
    return
  }

  mkdirSync(dirname(androidTargetFile), { recursive: true })
  copyFileSync(sourceFile, androidTargetFile)
  const hash = sha256File(androidTargetFile)
  console.log(`[sync-rules] 已将 shared-rules/subject-rules.json 同步至 Android assets (sha256=${hash.slice(0, 16)}...)`)
}

main()
