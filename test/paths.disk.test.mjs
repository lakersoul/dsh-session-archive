/**
 * 自包含磁盘布局测试（不读取 ~/.dsh，也不依赖外部夹具环境变量）。
 *
 * 在 mkdtemp 临时目录里按字面值构造：
 *   - 典型 cwd 对应的 projectKey 目录（knownMapping）
 *   - `_no-cwd` 分组
 *   - 每个项目下的会话目录和规范代际日志
 * 然后验证 paths.js 的读取与推导：目录形状、encodeSegment 不动点、
 * 代际日志识别、projectKey / sessionDir 拼装。
 *
 * 真实 DSH 宿主写出的目录由 `npm run e2e` 在隔离 DSH_HOME 中创建后对照验证。
 *
 * 运行：node test/paths.disk.test.mjs
 */

import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import {
  NO_CWD_SEGMENT,
  encodeSegment,
  parseGenerationLogFilename,
  pickGenerationLog,
  projectKey,
  sessionDir,
} from '../lib/paths.js'

const ROOT = mkdtempSync(join(tmpdir(), 'sa-paths-disk-'))
after(() => rmSync(ROOT, { recursive: true, force: true }))

const SESSION_ID = 'session-abc'
const knownMapping = [
  ['/home/user', '--home-user--'],
  ['/home/user/.local/bin', '--home-user-.local-bin--'],
  ['/home/user/workspace/alpha', '--home-user-workspace-alpha--'],
  ['/home/user/workspace/beta', '--home-user-workspace-beta--'],
  ['/home/user/workspace/demo', '--home-user-workspace-demo--'],
]

// 用字面目录名搭夹具，不用被测函数生成期望值，避免“自我证明”。
for (const [, dirName] of knownMapping) {
  const dir = join(ROOT, dirName, SESSION_ID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl'), '{"type":"session"}\n', 'utf8')
}
// 无 cwd 的会话使用特殊分组目录，不服从 --…-- 形状。
{
  const dir = join(ROOT, NO_CWD_SEGMENT, SESSION_ID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl'), '{"type":"session"}\n', 'utf8')
}

const projectDirs = readdirSync(ROOT, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)

test('项目目录名符合 projectKey 形状契约（_no-cwd 除外）', () => {
  for (const name of projectDirs) {
    if (name === NO_CWD_SEGMENT) continue
    assert.ok(name.startsWith('--') && name.endsWith('--'), `${name}: 不符合 --…-- 包裹形状`)
    const inner = name.slice(2, -2)
    assert.ok(inner.length > 0, `${name}: 内层为空`)
    assert.ok(!inner.includes('/') && !inner.includes('\\'), `${name}: 仍含路径分隔符`)
  }
})

test('会话目录名满足 encodeSegment 不动点', () => {
  for (const project of projectDirs) {
    for (const entry of readdirSync(join(ROOT, project), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      assert.equal(encodeSegment(entry.name), entry.name, `${project}/${entry.name}: encodeSegment 非不动点`)
    }
  }
})

test('会话目录能识别出规范代际日志', () => {
  for (const project of projectDirs) {
    for (const entry of readdirSync(join(ROOT, project), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(ROOT, project, entry.name)
      const files = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name)
      const picked = pickGenerationLog(files)
      assert.notEqual(picked, null, `${project}/${entry.name}: 未识别到代际日志`)
      assert.ok(files.includes(picked), `${project}/${entry.name}: 选中了不存在的文件 ${picked}`)
      assert.notEqual(parseGenerationLogFilename(picked), null, `${project}/${entry.name}: 日志文件名无法解析`)
    }
  }
})

test('knownMapping 与 projectKey 推导一致（全部命中）', () => {
  let hits = 0
  for (const [cwd, dirName] of knownMapping) {
    if (!projectDirs.includes(dirName)) continue
    hits++
    assert.equal(projectKey(cwd), dirName)
  }
  assert.equal(hits, knownMapping.length, '夹具中的已知映射应全部命中')
})

test('sessionDir 拼装与磁盘上的真实目录一致', () => {
  let checked = 0
  for (const [cwd, dirName] of knownMapping) {
    const projectPath = join(ROOT, dirName)
    for (const entry of readdirSync(projectPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      assert.equal(sessionDir(ROOT, cwd, entry.name), join(projectPath, entry.name))
      checked++
    }
  }
  assert.ok(checked >= knownMapping.length)
})
