/**
 * 测试入口：按层运行套件。
 * 运行：node test/run.mjs [--tier=unit|host|all]
 *   unit（默认）  不需要安装 DSH 的自包含单元/回归套件
 *   host          需要已安装 DSH 的宿主组装/接口套件
 *   all           unit + host（不含 e2e）
 */

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { SUITES } from './suites.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const TIERS = { unit: '单元/回归（自包含）', host: '宿主（需要已安装 DSH）', all: '全部（unit + host）' }

let tier = 'unit'
for (const arg of process.argv.slice(2)) {
  if (arg === '--tier=unit') tier = 'unit'
  else if (arg === '--tier=host') tier = 'host'
  else if (arg === '--tier=all') tier = 'all'
  else {
    console.error(`未知参数：${arg}。用法：node test/run.mjs [--tier=unit|host|all]`)
    process.exit(64)
  }
}

const suites = SUITES.filter((suite) => tier === 'all' || suite.tier === tier)
if (suites.length === 0) {
  console.error(`没有 tier=${tier} 的测试套件`)
  process.exit(1)
}

let passedSuites = 0
let failedSuites = 0

for (const { label, file } of suites) {
  console.log(`\n${'═'.repeat(60)}\n▶ ${label}  (${file})\n${'═'.repeat(60)}`)
  const result = spawnSync(process.execPath, [join(HERE, file)], { stdio: 'inherit' })
  if (result.error !== undefined) {
    failedSuites++
    console.error(`\n✗ ${label} 无法启动（${result.error.message}）`)
  } else if (result.status !== 0) {
    failedSuites++
    console.error(`\n✗ ${label} 失败（退出码 ${result.status}）`)
  } else {
    passedSuites++
  }
}

console.log(`\n${'═'.repeat(60)}`)
console.log(`层级：${TIERS[tier]}；通过 ${passedSuites} 套，失败 ${failedSuites} 套（共 ${suites.length} 套）`)
if (failedSuites === 0) {
  console.log(`全部测试套件通过 ✓（共 ${suites.length} 套）`)
  process.exit(0)
}
console.error(`有 ${failedSuites}/${suites.length} 套测试失败 ✗`)
process.exit(1)
