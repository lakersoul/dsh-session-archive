/**
 * install.mjs 生命周期测试（沙盒 profile）。
 * 运行：node test/install.test.mjs
 *
 * 为什么值得测：安装/卸载会**改写使用者的 profile manifest 与 patch 层**，
 * 而这是本项目唯一会动到 profile 配置的操作。此前只做过 --dry-run，
 * 真实落盘路径（备份、符号链接、幂等、卸载、不变量拦截）都还没验证。
 *
 * 测试全部在临时目录里进行，**绝不触碰真实 profile**。
 */

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTempDir, removeTempDir } from './support/temp.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_DIR = join(HERE, '..')
const INSTALL = join(PKG_DIR, 'install.mjs')
const NAME = '@lakersoul/dsh-session-archive'
const ROW_ID = 'session-archive'

/** 造一个与真实 profile 同构的沙盒。 */
function makeSandbox({ patchBody = null, manifestExtra = {} } = {}) {
  const dir = makeTempDir('sa-install-')
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  const manifest = {
    name: 'sandbox-profile',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    ...manifestExtra,
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  if (patchBody !== null) writeFileSync(join(dir, 'cordis.patch.yml'), patchBody, 'utf8')
  return dir
}

function runInstaller(sandbox, args = []) {
  return spawnSync(process.execPath, [INSTALL, '--profile', sandbox, ...args], {
    encoding: 'utf8',
    cwd: PKG_DIR,
  })
}

function readManifest(sandbox) {
  return JSON.parse(readFileSync(join(sandbox, 'package.json'), 'utf8'))
}

test("[1] dry-run 不落盘", async (t) => {
  const sandbox = makeSandbox()
  t.after(() => removeTempDir(sandbox))
  const before = readFileSync(join(sandbox, 'package.json'), 'utf8')
  const r = runInstaller(sandbox, ['--dry-run'])
  await t.test('退出码 0', () => assert.equal(r.status, 0, r.stderr))
  await t.test('manifest 未被改写', () => {
    assert.equal(readFileSync(join(sandbox, 'package.json'), 'utf8'), before)
  })
  await t.test('未建立符号链接', () => {
    assert.equal(existsSync(join(sandbox, 'node_modules', NAME)), false)
  })
  await t.test('输出里说明了将要做的改动', () => {
    assert.ok(r.stdout.includes('计划改动'))
    assert.ok(r.stdout.includes('dsh.profile.bundles 追加'))
  })
  await t.test('输出里声明了不变量', () => {
    assert.ok(r.stdout.includes('未禁用任何原生核心行'))
  })
})

test("[2] 正规 bundle 通道：安装", async (t) => {
  const sandbox = makeSandbox({ patchBody: '- id: hmr\n  disabled: false\n' })
  t.after(() => removeTempDir(sandbox))
  const r = runInstaller(sandbox)
  await t.test('退出码 0', () => assert.equal(r.status, 0, r.stderr))

  const manifest = readManifest(sandbox)
  await t.test('dependencies 记录 link: 规格', () => {
    assert.equal(manifest.dependencies[NAME], `link:${PKG_DIR}`)
  })
  await t.test('bundles 追加了包名（置于末位）', () => {
    const bundles = manifest.dsh.profile.bundles
    assert.equal(bundles[bundles.length - 1], NAME)
  })
  await t.test('建立符号链接指向本包目录', () => {
    const link = join(sandbox, 'node_modules', NAME)
    assert.equal(lstatSync(link).isSymbolicLink(), true)
    assert.equal(readlinkSync(link), PKG_DIR)
  })
  await t.test('manifest 备份已生成', () => {
    const backups = readdirSync(sandbox).filter((f) => f.startsWith('package.json.bak-'))
    assert.ok(backups.length >= 1, '应生成备份')
  })
  await t.test('★ 不变量：未 disabled 任何原生核心行', () => {
    const patch = readFileSync(join(sandbox, 'cordis.patch.yml'), 'utf8')
    for (const row of ['workspace', 'session-projection-cache', 'ui-workspace']) {
      const re = new RegExp(`-\\s*id:\\s*${row}\\s*\\n\\s*disabled:\\s*true`)
      assert.equal(re.test(patch), false, `不得禁用 ${row}`)
    }
  })
})

test("[3] 幂等：重复安装不产生重复条目", async (t) => {
  const sandbox = makeSandbox()
  t.after(() => removeTempDir(sandbox))
  runInstaller(sandbox)
  const first = readFileSync(join(sandbox, 'package.json'), 'utf8')
  const r2 = runInstaller(sandbox)
  const second = readFileSync(join(sandbox, 'package.json'), 'utf8')

  await t.test('第二次退出码 0', () => assert.equal(r2.status, 0, r2.stderr))
  await t.test('manifest 完全未变', () => assert.equal(second, first))
  await t.test('提示已是目标状态', () => assert.ok(r2.stdout.includes('已是目标状态')))
  await t.test('bundles 里只有一条', () => {
    const bundles = readManifest(sandbox).dsh.profile.bundles
    assert.equal(bundles.filter((b) => b === NAME).length, 1)
  })
})

test(`[3b] ★ ${process.platform === 'win32' ? 'Windows junction' : '相对符号链接'}：解析正确即视为已就绪（防误报"指向他处"）`, async (t) => {
  const sandbox = makeSandbox()
  t.after(() => removeTempDir(sandbox))
  runInstaller(sandbox)
  // POSIX: 把绝对链接改写成相对链接（pnpm 规范化 link: 后的形态），解析结果不变则不应改写。
  // Windows: junction 目标必须是绝对路径，因此只验证解析后指向本包目录。
  const link = join(sandbox, 'node_modules', NAME)
  rmSync(link, { force: true })
  const rel = relative(dirname(link), PKG_DIR)
  const isWindows = process.platform === 'win32'
  symlinkSync(isWindows ? PKG_DIR : rel, link, isWindows ? 'junction' : 'dir')

  let literal = null
  if (isWindows) {
    await t.test('junction 解析后指向本包目录', () => assert.equal(realpathSync(link), realpathSync(PKG_DIR)))
  } else {
    literal = readlinkSync(link)
    await t.test('链接字面量确实是相对的', () => assert.ok(!literal.startsWith('/'), literal))
    await t.test('链接解析后指向本包目录', () => assert.equal(realpathSync(link), realpathSync(PKG_DIR)))
  }

  const r = runInstaller(sandbox)
  await t.test('退出码 0', () => assert.equal(r.status, 0, r.stderr))
  await t.test('★ 不误报需要改动', () => {
    assert.ok(!r.stdout.includes('指向他处'), `不该报"指向他处"：\n${r.stdout}`)
    assert.ok(r.stdout.includes('已是目标状态'), r.stdout)
  })
  if (isWindows) {
    await t.test('junction 未被改写，仍解析到本包目录', () => assert.equal(realpathSync(link), realpathSync(PKG_DIR)))
  } else {
    await t.test('链接未被改写（仍是相对的）', () => assert.equal(readlinkSync(link), literal))
  }

})

test("[4] 卸载：两条通道都清", async (t) => {
  const sandbox = makeSandbox()
  t.after(() => removeTempDir(sandbox))
  runInstaller(sandbox)
  const r = runInstaller(sandbox, ['--remove'])

  await t.test('退出码 0', () => assert.equal(r.status, 0, r.stderr))
  const manifest = readManifest(sandbox)
  await t.test('dependencies 条目已移除', () => assert.equal(manifest.dependencies[NAME], undefined))
  await t.test('bundles 条目已移除', () => {
    assert.equal(manifest.dsh.profile.bundles.includes(NAME), false)
  })
  await t.test('符号链接已删除', () => {
    assert.equal(existsSync(join(sandbox, 'node_modules', NAME)), false)
  })
  await t.test('其它 bundle 未受影响', () => {
    assert.ok(manifest.dsh.profile.bundles.includes('@deepseek-ai/dsh-base'))
  })
})

test("[5] ★ 不变量拦截：patch 层若禁用原生行，安装必须被拒绝", async (t) => {
  const sandbox = makeSandbox({ patchBody: '- id: workspace\n  disabled: true\n' })
  t.after(() => removeTempDir(sandbox))
  const before = readFileSync(join(sandbox, 'package.json'), 'utf8')
  const r = runInstaller(sandbox)

  await t.test('退出码非 0', () => assert.equal(r.status, 1, '必须拒绝写入'))
  await t.test('报错说明了违反的不变量', () => {
    assert.ok(r.stderr.includes('检测到对原生核心行的禁用'), r.stderr)
    assert.ok(r.stderr.includes('workspace'))
  })
  await t.test('★ manifest 未被改写（拒绝时不半写）', () => {
    assert.equal(readFileSync(join(sandbox, 'package.json'), 'utf8'), before)
  })
  await t.test('未建立符号链接', () => {
    assert.equal(existsSync(join(sandbox, 'node_modules', NAME)), false)
  })
})

test("[6] 三种原生行逐一拦截", async (t) => {
  for (const row of ['workspace', 'session-projection-cache', 'ui-workspace']) {
    const sandbox = makeSandbox({ patchBody: `- id: ${row}\n  disabled: true\n` })
    t.after(() => removeTempDir(sandbox))
    const r = runInstaller(sandbox)
    await t.test(`禁用 ${row} → 被拒绝`, () => {
      assert.equal(r.status, 1, `应拒绝 ${row}`)
      assert.ok(r.stderr.includes(row))
    })
  }
})

test("[7] 手动通道：写入手动段并摘除 bundle 条目", async (t) => {
  const sandbox = makeSandbox({ patchBody: '# profile patch\n- id: hmr\n  disabled: false\n' })
  t.after(() => removeTempDir(sandbox))
  const r = runInstaller(sandbox, ['--manual'])

  await t.test('退出码 0', () => assert.equal(r.status, 0, r.stderr))
  const patch = readFileSync(join(sandbox, 'cordis.patch.yml'), 'utf8')
  await t.test('patch 里出现本插件的手动段标记', () => {
    assert.ok(patch.includes(`${NAME}:begin`))
    assert.ok(patch.includes(`${NAME}:end`))
  })
  await t.test('手动段引用 host 绝对路径', () => {
    assert.ok(patch.includes(join(PKG_DIR, 'lib', 'index.js')))
  })
  await t.test('bundles 里**没有**本包（避免双挂）', () => {
    assert.equal(readManifest(sandbox).dsh.profile.bundles.includes(NAME), false)
  })
  await t.test('原有 patch 内容未被破坏', () => {
    assert.ok(patch.includes('# profile patch'))
    assert.ok(patch.includes('- id: hmr'))
  })

  // 再切回正规通道：手动段应被摘除
  const r2 = runInstaller(sandbox)
  const patch2 = readFileSync(join(sandbox, 'cordis.patch.yml'), 'utf8')
  await t.test('切回正规通道后手动段被摘除', () => {
    assert.equal(r2.status, 0, r2.stderr)
    assert.equal(patch2.includes(`${NAME}:begin`), false)
  })
  await t.test('切回后 bundles 里有本包', () => {
    assert.ok(readManifest(sandbox).dsh.profile.bundles.includes(NAME))
  })
})

test("[8] 边界：manifest 缺失 / 非法 JSON", async (t) => {
  const empty = makeTempDir('sa-install-')
  t.after(() => removeTempDir(empty))
  const r = runInstaller(empty)
  await t.test('缺 manifest → 明确报错并退出 1', () => {
    assert.equal(r.status, 1)
    assert.ok(r.stderr.includes('找不到 profile manifest'))
  })

  const bad = makeTempDir('sa-install-')
  t.after(() => removeTempDir(bad))
  writeFileSync(join(bad, 'package.json'), '{not json', 'utf8')
  const r2 = runInstaller(bad)
  await t.test('非法 JSON → 明确报错并退出 1', () => {
    assert.equal(r2.status, 1)
    assert.ok(r2.stderr.includes('不是合法 JSON'))
  })
})

test('[9] 旧无作用域安装迁移到 @lakersoul 包名', async (t) => {
  const legacyName = 'dsh-session-archive'
  const sandbox = makeSandbox({
    manifestExtra: {
      dependencies: { [legacyName]: `link:${PKG_DIR}` },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', legacyName] } },
    },
  })
  t.after(() => removeTempDir(sandbox))
  const legacyBlock = [
    `# ── ${legacyName}:begin（本段由 install.mjs 生成/维护）`,
    '# 手动通道：把插件行写进 profile 自己的 patch 层（绝对路径）。',
    '- insert:',
    `    - id: ${ROW_ID}`,
    `      name: '${join(PKG_DIR, 'lib', 'index.js')}'`,
    `# ── ${legacyName}:end`,
  ].join('\n')
  writeFileSync(join(sandbox, 'cordis.patch.yml'), `# profile patch\n${legacyBlock}\n`, 'utf8')
  const legacyLink = join(sandbox, 'node_modules', legacyName)
  symlinkSync(PKG_DIR, legacyLink, process.platform === 'win32' ? 'junction' : 'dir')

  const r = runInstaller(sandbox)
  await t.test('安装成功且备份文件名不含作用域分隔符', () => {
    assert.equal(r.status, 0, r.stderr)
    const backups = readdirSync(sandbox).filter((f) => f.startsWith('package.json.bak-'))
    assert.equal(backups.length, 1)
    assert.equal(backups[0].includes('/'), false)
  })
  await t.test('manifest 与 bundles 都切到新包名并移除旧项', () => {
    const manifest = readManifest(sandbox)
    assert.equal(manifest.dependencies[legacyName], undefined)
    assert.equal(manifest.dependencies[NAME], `link:${PKG_DIR}`)
    assert.equal(manifest.dsh.profile.bundles.includes(legacyName), false)
    assert.ok(manifest.dsh.profile.bundles.includes(NAME))
  })
  await t.test('旧链接被移除，新作用域链接指向本包', () => {
    assert.equal(existsSync(legacyLink), false)
    const newLink = join(sandbox, 'node_modules', NAME)
    assert.equal(realpathSync(newLink), realpathSync(PKG_DIR))
  })
  await t.test('旧手动 insert 段被摘除', () => {
    const patch = readFileSync(join(sandbox, 'cordis.patch.yml'), 'utf8')
    assert.equal(patch.includes(`${legacyName}:begin`), false)
    assert.equal(patch.includes(`${legacyName}:end`), false)
    assert.ok(patch.includes('# profile patch'))
  })
})
