/**
 * host half 的 apply() 冒烟测试（mock ctx）。
 *
 * 运行：node test/host.apply.test.mjs
 *
 * 验证点：
 *  1. 10 条路由都注册了正确的 path / methods，且都在官方 /api 前缀下；
 *  2. `list` 已实现（P1）：能组装真实响应；数据源不可读时 fail-loud（503）而非回空列表；
 *  3. 未实现的路由返回 501，不返回假成功；
 *  4. 每个注册都持有了 disposer，且 ctx.effect 的清理函数会逐个调用它们
 *     （这是与 archive-manager "丢弃 disposer" 相反的刻意做法）；
 *  5. connection.fetch 不可用时只告警、不抛错（不影响 DSH 启动）。
 */

import { strict as assert } from 'node:assert'
import { test, after } from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apply,
  API_PREFIX,
  name,
  readArchivedIds,
  readLiveHeaders,
  readPersistedItems,
  resolveTitles,
} from '../lib/index.js'
import { projectKey } from '../lib/paths.js'
import { createMockContext } from './support/mock-context.mjs'
import { makeTempDir, removeTempDir } from './support/temp.mjs'

// 整个文件共用的隔离归档根：任何用例都不得读到使用者**真实的** ~/.dsh/session-archive。
// 早前有个用例用裸 createMockContext() 并断言"回收站为空"，一旦真实回收站里有条目就会假失败。
const DEFAULT_ARCHIVE_ROOT = makeTempDir('sa-apply-root-')
process.env.DSH_SESSION_ARCHIVE_ROOT = DEFAULT_ARCHIVE_ROOT

const hdr = (id, extra = {}) => ({ id, createdAt: 1000, updatedAt: 2000, cwd: '/w', ...extra })

const post = (path) => new Request(`http://127.0.0.1${path}`, { method: 'POST' })
const postJson = (path, payload) => new Request(`http://127.0.0.1${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
})

function installProjectionCacheTable(services, records) {
  const rows = new Map(Object.entries(records))
  const deleted = []
  const table = {
    keys() { return rows.keys() },
    get(id) { return rows.get(id) },
    async delete(id) {
      deleted.push(id)
      return rows.delete(id)
    },
  }
  services.sessionProjectionCache = { table }
  return { table, rows, deleted }
}

test("[1] 路由注册", async (t) => {
  const { ctx, registered, logs } = createMockContext()
  apply(ctx)
  await t.test('注册了 10 条路由', () => assert.equal(registered.length, 10))
  await t.test('全部挂在官方 /api 前缀下', () => {
    for (const r of registered) assert.ok(r.path.startsWith('/api/'), `非 /api 前缀: ${r.path}`)
  })
  await t.test('path 使用本插件前缀', () => {
    for (const r of registered) assert.ok(r.path.startsWith(API_PREFIX), `前缀不符: ${r.path}`)
  })
  await t.test('全部只接受 POST', () => {
    for (const r of registered) assert.deepEqual(r.methods, ['POST'])
  })
  await t.test('全部声明 requestBody=buffered', () => {
    for (const r of registered) assert.equal(r.requestBody, 'buffered')
  })
  await t.test('路径集合与预期一致', () => {
    const paths = registered.map((r) => r.path).sort()
    assert.deepEqual(paths, [
      `${API_PREFIX}list`, `${API_PREFIX}purge`, `${API_PREFIX}restore`,
      `${API_PREFIX}trash`, `${API_PREFIX}unarchive`, `${API_PREFIX}delete`,
      `${API_PREFIX}purgeExpired`, `${API_PREFIX}repairOrphans`,
      `${API_PREFIX}cacheResidue`, `${API_PREFIX}purgeCacheResidue`,
    ].sort())
  })
  await t.test('挂载日志被记录', () => assert.ok(logs.info.some((m) => m.includes('已挂载 10/10'))))
})

test('返回 200 且带 items/summary/sources', async () => {
  const { ctx, registered } = createMockContext({
    sessions: { list: () => [{ header: hdr('a') }], get: () => undefined },
    persistence: { list: async () => [{ header: hdr('b') }] },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}list`)
  const response = await route.fetch(post(`${API_PREFIX}list`))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.items.length, 3)
  assert.deepEqual(body.summary, { total: 3, ok: 2, missing: 1, live: 1, running: 0, agentOwned: 0 })
  assert.equal(body.sources.archived, 'workspaceRegistry.state')
  assert.equal(body.sources.live, 1)
  assert.equal(body.sources.persisted, 1)
})
test('按活动时间降序、missing 排最后', async () => {
  const { ctx, registered } = createMockContext({
    registry: { state: { archivedSessionIds: ['old', 'new', 'ghost'] } },
    persistence: {
      list: async () => [hdr('old', { updatedAt: 100 }), hdr('new', { updatedAt: 300 })],
    },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}list`)
  const body = await (await route.fetch(post(`${API_PREFIX}list`))).json()
  assert.deepEqual(body.items.map((i) => i.sessionId), ['new', 'old', 'ghost'])
  assert.equal(body.items[2].state, 'missing')
})
test('无响应体也可用（POST 无 body）', async () => {
  const { ctx, registered } = createMockContext()
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}list`)
  const response = await route.fetch(post(`${API_PREFIX}list`))
  assert.equal(response.status, 200)
})

test('registry.state 不存在 → 503', async () => {
  const { ctx, registered, logs } = createMockContext({ withState: false })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}list`)
  const response = await route.fetch(post(`${API_PREFIX}list`))
  assert.equal(response.status, 503, '必须 fail-loud，而不是 200 + 空列表')
  const body = await response.json()
  assert.equal(body.error, 'state-unreadable')
  assert.ok(logs.error.some((m) => m.includes('列出归档失败')))
})
test('archivedSessionIds 不是数组 → 503', async () => {
  const { ctx, registered } = createMockContext({ registry: { state: { archivedSessionIds: 'oops' } } })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}list`)
  const response = await route.fetch(post(`${API_PREFIX}list`))
  assert.equal(response.status, 503)
})
test('registry 整个缺失 → 503（不是崩溃）', async () => {
  const { ctx, registered } = createMockContext({ registry: undefined, withState: false })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}list`)
  const response = await route.fetch(post(`${API_PREFIX}list`))
  assert.equal(response.status, 503)
})
test('sessions/persistence 缺失时仍能工作（降级为空来源）', async () => {
  const { ctx, registered } = createMockContext({ sessions: undefined, persistence: undefined })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}list`)
  const body = await (await route.fetch(post(`${API_PREFIX}list`))).json()
  assert.equal(body.summary.total, 3)
  assert.equal(body.summary.ok, 0)
  assert.equal(body.summary.missing, 3)
})
test('persistence.list() 抛错时降级，不影响整体', async () => {
  const { ctx, registered } = createMockContext({ persistence: { list: async () => { throw new Error('boom') } } })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}list`)
  const response = await route.fetch(post(`${API_PREFIX}list`))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.sources.persisted, 0)
})

test('trash 列表为空时返回 200 + summary', async () => {
  const { ctx, registered } = createMockContext()
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}trash`)
  const response = await route.fetch(post(`${API_PREFIX}trash`))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.deepEqual(body.entries, [])
  assert.equal(body.summary.total, 0)
  assert.ok(body.limits.maxEntries > 0)
})
test('delete 缺 sessionId → 400', async () => {
  const { ctx, registered } = createMockContext()
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}delete`)
  assert.equal((await route.fetch(postJson(`${API_PREFIX}delete`, {}))).status, 400)
})
test('restore 条目不存在 → 404 entry-not-found', async () => {
  const { ctx, registered } = createMockContext()
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}restore`)
  const response = await route.fetch(postJson(`${API_PREFIX}restore`, { sessionId: 'nope' }))
  assert.equal(response.status, 404)
  const body = await response.json()
  assert.equal(body.error, 'entry-not-found')
})
test('purge 条目不存在 → 404 entry-not-found', async () => {
  const { ctx, registered } = createMockContext()
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}purge`)
  const response = await route.fetch(postJson(`${API_PREFIX}purge`, { sessionId: 'nope' }))
  assert.equal(response.status, 404)
  assert.equal((await response.json()).error, 'entry-not-found')
})
test('delete 对定位不到的会话 → 明确报错（绝不静默成功）', async () => {
  const { ctx, registered } = createMockContext({
    persistence: { list: async () => [] },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}delete`)
  const response = await route.fetch(postJson(`${API_PREFIX}delete`, { sessionId: 'ghost' }))
  assert.ok(response.status >= 400, `应报错，实际 ${response.status}`)
  const body = await response.json()
  assert.ok(body.error !== undefined)
  assert.notEqual(response.status, 200, '绝不允许"看起来删了其实没删"')
})

test('恢复成功：200 且集合已更新', async () => {
  const { ctx, registered, setStateCalls } = createMockContext({
    registry: { state: { archivedSessionIds: ['a', 'b'] } },
    // 会话确实存在，避免被判为陈旧标记
    sessions: { list: () => [{ header: hdr('a') }], get: (id) => (id === 'a' ? { id } : undefined) },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  const response = await route.fetch(postJson(`${API_PREFIX}unarchive`, { sessionId: 'a' }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.changed, true)
  assert.deepEqual(body.archivedSessionIds, ['b'])
  assert.equal(setStateCalls.length, 1, '应恰好写盘一次')
})
test('幂等：不在归档集合里 → 200 changed:false', async () => {
  const { ctx, registered } = createMockContext({ registry: { state: { archivedSessionIds: ['a'] } } })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  const body = await (await route.fetch(postJson(`${API_PREFIX}unarchive`, { sessionId: 'zzz' }))).json()
  assert.equal(body.ok, true)
  assert.equal(body.changed, false)
})
test('缺 sessionId → 400', async () => {
  const { ctx, registered } = createMockContext()
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  assert.equal((await route.fetch(postJson(`${API_PREFIX}unarchive`, {}))).status, 400)
})
test('陈旧标记（会话不存在）→ 409，且未改状态', async () => {
  const { ctx, registered } = createMockContext({
    registry: { state: { archivedSessionIds: ['ghost'] } },
    sessions: { list: () => [], get: () => undefined },
    persistence: { list: async () => [] },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  const response = await route.fetch(postJson(`${API_PREFIX}unarchive`, { sessionId: 'ghost' }))
  assert.equal(response.status, 409)
  const body = await response.json()
  assert.equal(body.error, 'session-gone')
})
test('陈旧标记 + allowStale:true → 200 并清除', async () => {
  const { ctx, registered } = createMockContext({
    registry: { state: { archivedSessionIds: ['ghost'] } },
    sessions: { list: () => [], get: () => undefined },
    persistence: { list: async () => [] },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  const response = await route.fetch(postJson(`${API_PREFIX}unarchive`, { sessionId: 'ghost', allowStale: true }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.archivedSessionIds, [])
})
test('会话在持久化里存在 → 正常恢复（不误判为陈旧）', async () => {
  const { ctx, registered } = createMockContext({
    registry: { state: { archivedSessionIds: ['s1'] } },
    sessions: { list: () => [], get: () => undefined },
    persistence: { list: async () => [{ header: hdr('s1') }] },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  assert.equal((await route.fetch(postJson(`${API_PREFIX}unarchive`, { sessionId: 's1' }))).status, 200)
})
test('state 不可读 → 503 fail-loud', async () => {
  const { ctx, registered } = createMockContext({ withState: false })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  const response = await route.fetch(postJson(`${API_PREFIX}unarchive`, { sessionId: 'a' }))
  assert.equal(response.status, 503)
})
test('空请求体不炸（仍按缺参数处理）', async () => {
  const { ctx, registered } = createMockContext()
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  const response = await route.fetch(new Request(`http://127.0.0.1${API_PREFIX}unarchive`, { method: 'POST' }))
  assert.equal(response.status, 400)
})
test('响应声明 no-store', async () => {
  const { ctx, registered } = createMockContext()
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}list`)
  const response = await route.fetch(post(`${API_PREFIX}list`))
  assert.ok(response.headers.get('cache-control').includes('no-store'))
})

test('live 但非 running 的会话**不**被拒绝为 session-running', async (t) => {
  const sessionId = 'session-live-idle-0001'
  const sandbox = await mkdtemp(join(tmpdir(), 'sa-live-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  process.env.DSH_SESSION_ARCHIVE_ROOT = join(sandbox, 'archive')
  const sessionsRoot = join(sandbox, 'sessions')
  const cwd = '/home/user/workspace/demo'
  const dir = join(sessionsRoot, projectKey(cwd), sessionId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v3.jsonl.zstd'), 'x'.repeat(32), 'utf8')

  const { ctx, registered } = createMockContext({
    registry: { state: { archivedSessionIds: [sessionId] } },
    // 会话是 live（在内存 store 里），但 agent 不存在/未运行
    sessions: { list: () => [{ header: hdr(sessionId) }], get: () => ({ id: sessionId }) },
    persistence: { list: async () => [{ header: { id: sessionId, cwd, createdAt: 1, updatedAt: 2 } }], root: sessionsRoot },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}delete`)
  const res = await route.fetch(postJson(`${API_PREFIX}delete`, { sessionId }))
  assert.notEqual(res.status, 409, 'live 空闲会话不应被判为 session-running')
  const body = await res.json()
  assert.notEqual(body.error, 'session-running', `不应返回 session-running，实际 ${JSON.stringify(body)}`)

  process.env.DSH_SESSION_ARCHIVE_ROOT = DEFAULT_ARCHIVE_ROOT
})

test('persistence.list() 抛错 → 保守认为存在 → 正常恢复（不误判为陈旧）', async () => {
  const { ctx, registered } = createMockContext({
    registry: { state: { archivedSessionIds: ['s1'] } },
    sessions: { list: () => [], get: () => undefined },
    persistence: { list: async () => { throw new Error('disk temporarily unavailable') } },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  const response = await route.fetch(postJson(`${API_PREFIX}unarchive`, { sessionId: 's1' }))
  assert.equal(response.status, 200, '列举失败不能当成"会话不存在"，否则会清掉有效归档标记')
})
test('sessions.get() 抛错 → 保守认为存在 → 正常恢复', async () => {
  const { ctx, registered } = createMockContext({
    registry: { state: { archivedSessionIds: ['s1'] } },
    sessions: { list: () => [], get: () => { throw new Error('probe failed') } },
    persistence: { list: async () => [] },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  const response = await route.fetch(postJson(`${API_PREFIX}unarchive`, { sessionId: 's1' }))
  assert.equal(response.status, 200, '探测失败应保守放行，而不是判定为陈旧')
})
test('确实不存在（两处都没有且都不报错）→ 判为陈旧 409', async () => {
  const { ctx, registered } = createMockContext({
    registry: { state: { archivedSessionIds: ['ghost'] } },
    sessions: { list: () => [], get: () => undefined },
    persistence: { list: async () => [] },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  const response = await route.fetch(postJson(`${API_PREFIX}unarchive`, { sessionId: 'ghost' }))
  assert.equal(response.status, 409)
  assert.equal((await response.json()).error, 'session-gone')
})
test('非法 sessionId 类型 → 400', async () => {
  const { ctx, registered } = createMockContext()
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}unarchive`)
  for (const bad of [null, 42, {}, '']) {
    const response = await route.fetch(postJson(`${API_PREFIX}unarchive`, { sessionId: bad }))
    assert.equal(response.status, 400, `应拒绝 ${JSON.stringify(bad)}`)
  }
})

test("[4d] 数据源适配器（含 fail-loud 形状校验）", async (t) => {
  await t.test('readArchivedIds：正常读取', () => {
    const r = readArchivedIds({ state: { archivedSessionIds: ['a', 'b'] } })
    assert.equal(r.ok, true)
    assert.deepEqual(r.ids, ['a', 'b'])
    assert.equal(r.source, 'workspaceRegistry.state')
  })
  await t.test('readArchivedIds：过滤非法元素', () => {
    const r = readArchivedIds({ state: { archivedSessionIds: ['a', null, '', 42, 'b'] } })
    assert.deepEqual(r.ids, ['a', 'b'])
  })
  await t.test('★ readArchivedIds：registry / state / 数组形状不对 → 明确失败', () => {
    for (const bad of [
      undefined, null, {},
      { state: null },
      { state: 'oops' },
      { state: {} },
      { state: { archivedSessionIds: 'oops' } },
    ]) {
      const r = readArchivedIds(bad)
      assert.equal(r.ok, false, `应拒绝 ${JSON.stringify(bad)}`)
      assert.ok(typeof r.reason === 'string' && r.reason.length > 0)
    }
  })

  await t.test('readLiveHeaders：正常与异常输入', () => {
    assert.deepEqual(readLiveHeaders({ list: () => [{ header: { id: 'x' } }] }), [{ id: 'x' }])
    assert.deepEqual(readLiveHeaders(undefined), [])
    assert.deepEqual(readLiveHeaders({}), [])
    assert.deepEqual(readLiveHeaders({ list: () => 'nope' }), [])
    assert.deepEqual(readLiveHeaders({ list: () => { throw new Error('boom') } }), [])
    // 过滤掉没有 header 的项
    assert.deepEqual(readLiveHeaders({ list: () => [null, {}, { header: null }, { header: { id: 'y' } }] }), [{ id: 'y' }])
  })

  await t.test('readPersistedItems：正常与异常输入', async () => {
    assert.deepEqual(await readPersistedItems({ list: async () => [{ header: { id: 'a' } }] }), [{ header: { id: 'a' } }])
    assert.deepEqual(await readPersistedItems(undefined), [])
    assert.deepEqual(await readPersistedItems({}), [])
    assert.deepEqual(await readPersistedItems({ list: async () => 'nope' }), [])
    assert.deepEqual(await readPersistedItems({ list: async () => { throw new Error('boom') } }), [])
  })

  await t.test('★ resolveTitles：正常取到标题', () => {
    const session = { id: 's1' }
    const titles = resolveTitles(
      { get: (s) => (s === session ? { title: '我的会话' } : undefined) },
      { get: (id) => (id === 's1' ? session : undefined) },
      [{ id: 's1' }],
    )
    assert.equal(titles.get('s1'), '我的会话')
  })
  await t.test('resolveTitles：sessionTitle 缺失 → 空 Map（不抛错）', () => {
    assert.equal(resolveTitles(undefined, { get: () => ({}) }, [{ id: 'a' }]).size, 0)
    assert.equal(resolveTitles({}, { get: () => ({}) }, [{ id: 'a' }]).size, 0)
  })
  await t.test('resolveTitles：sessions 缺失 → 空 Map', () => {
    assert.equal(resolveTitles({ get: () => ({ title: 't' }) }, undefined, [{ id: 'a' }]).size, 0)
    assert.equal(resolveTitles({ get: () => ({ title: 't' }) }, {}, [{ id: 'a' }]).size, 0)
  })
  await t.test('resolveTitles：会话查不到 / 标题为空 / 抛错 → 跳过该条', () => {
    const t1 = resolveTitles({ get: () => ({ title: 't' }) }, { get: () => undefined }, [{ id: 'a' }])
    assert.equal(t1.size, 0)
    const t2 = resolveTitles({ get: () => ({ title: '' }) }, { get: () => ({}) }, [{ id: 'a' }])
    assert.equal(t2.size, 0)
    const t3 = resolveTitles({ get: () => ({ title: 't' }) }, { get: () => { throw new Error('x') } }, [{ id: 'a' }])
    assert.equal(t3.size, 0)
  })
  await t.test('resolveTitles：逐条容错（一条抛错不影响其它条）', () => {
    const good = { id: 'good' }
    const titles = resolveTitles(
      { get: (s) => ({ title: s === good ? 'OK' : '' }) },
      { get: (id) => { if (id === 'bad') throw new Error('boom'); return id === 'good' ? good : undefined } },
      [{ id: 'bad' }, { id: 'good' }],
    )
    assert.equal(titles.get('good'), 'OK')
    assert.equal(titles.size, 1)
  })
})

test("[4e] ★ 删除/恢复必须对工作区记账对称（回归：恢复后会话消失）", async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'sa-attach-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  process.env.DSH_SESSION_ARCHIVE_ROOT = join(sandbox, 'archive')
  const sessionsRoot = join(sandbox, 'sessions')
  const cwd = '/home/user/workspace/demo'
  const sessionId = 'session-sym0001-0000-0000-0000-000000000001'
  const dir = join(sessionsRoot, projectKey(cwd), sessionId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v3.jsonl.zstd'), 'x'.repeat(48), 'utf8')

  const ws = { id: 'ws-open', path: cwd, sessionIds: [sessionId, 'session-other'] }
  const header = { id: sessionId, cwd, createdAt: 1, updatedAt: 2 }
  const { ctx, registered, attachCalls, detachCalls } = createMockContext({
    registry: { state: { archivedSessionIds: [sessionId] } },
    workspaces: [ws],
    sessions: { list: () => [], get: () => undefined },
    persistence: { list: async () => [{ header }], root: sessionsRoot },
  })
  apply(ctx)
  const del = registered.find((r) => r.path === `${API_PREFIX}delete`)
  const restore = registered.find((r) => r.path === `${API_PREFIX}restore`)

  await t.test('删除前：会话在工作区记账里', async () => {
    assert.ok(ws.sessionIds.includes(sessionId))
  })
  await t.test('删除成功', async () => {
    const res = await del.fetch(postJson(`${API_PREFIX}delete`, { sessionId }))
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()))
  })
  await t.test('★ 删除后：已从工作区记账摘除（否则会留幽灵行）', async () => {
    assert.equal(ws.sessionIds.includes(sessionId), false)
    assert.ok(detachCalls.includes(sessionId))
  })
  await t.test('★ 恢复后：必须重新挂回工作区记账（否则侧边栏看不到）', async () => {
    const res = await restore.fetch(postJson(`${API_PREFIX}restore`, { sessionId }))
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()))
    const body = await res.clone().json()
    assert.equal(body.reattached, true, `应挂回成功，实际 via=${body.reattachVia} detail=${body.reattachDetail}`)
    assert.ok(ws.sessionIds.includes(sessionId),
      `恢复后会话必须回到工作区记账，实际 sessionIds=${JSON.stringify(ws.sessionIds)}`)
  })
  await t.test('attachSession 确实被调用', async () => {
    assert.ok(attachCalls.includes(sessionId))
  })
  await t.test('其它会话的记账未受影响', async () => {
    assert.ok(ws.sessionIds.includes('session-other'))
  })

  process.env.DSH_SESSION_ARCHIVE_ROOT = DEFAULT_ARCHIVE_ROOT
})

test("[4f] ★ 孤立会话检测与修复（回归：恢复后会话在整个界面消失）", async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'sa-orphan-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  process.env.DSH_SESSION_ARCHIVE_ROOT = join(sandbox, 'archive')
  const sessionsRoot = join(sandbox, 'sessions')
  const cwd = '/home/user/workspace/demo'
  const orphanId = 'session-orphan01-0000-0000-0000-000000000001'
  const ownedId = 'session-owned001-0000-0000-0000-000000000002'
  const noCwdId = 'session-nocwd001-0000-0000-0000-000000000003'
  for (const id of [orphanId, ownedId, noCwdId]) {
    const d = join(sessionsRoot, projectKey(cwd), id)
    await mkdir(d, { recursive: true })
    await writeFile(join(d, 'session.v3.jsonl.zstd'), 'x', 'utf8')
  }

  const headers = [
    { id: orphanId, cwd, createdAt: 3, updatedAt: 3 },
    { id: ownedId, cwd, createdAt: 2, updatedAt: 2 },
    { id: noCwdId, createdAt: 1, updatedAt: 1 }, // 无 cwd → 本就该未分组，不算孤立
  ]
  // ownedId 已在工作区记账里；orphanId 不在 —— 模拟"旧版本恢复后遗留"
  const ws = { id: 'ws-open', path: cwd, sessionIds: [ownedId] }

  const { ctx, registered, workspaceEntities } = createMockContext({
    registry: { state: { archivedSessionIds: [] } },
    workspaces: [ws],
    sessions: { list: () => [], get: () => undefined },
    persistence: { list: async () => headers.map((header) => ({ header })), root: sessionsRoot },
  })
  apply(ctx)
  const list = registered.find((r) => r.path === `${API_PREFIX}list`)
  const repair = registered.find((r) => r.path === `${API_PREFIX}repairOrphans`)

  await t.test('★ list 报告出孤立会话（且只报"本该有归属"的）', async () => {
    const body = await (await list.fetch(post(`${API_PREFIX}list`))).json()
    const ids = (body.orphans ?? []).map((o) => o.sessionId)
    assert.deepEqual(ids, [orphanId],
      `应只报 ${orphanId}，实际 ${JSON.stringify(ids)}（ownedId 已记账、noCwdId 本无归属）`)
  })
  await t.test('孤立条目带出 cwd 与所属工作区', async () => {
    const body = await (await list.fetch(post(`${API_PREFIX}list`))).json()
    const o = body.orphans[0]
    assert.equal(o.cwd, cwd)
    assert.equal(o.workspaceId, 'ws-open')
  })
  await t.test('★ 修复后孤立会话被挂回工作区', async () => {
    const res = await repair.fetch(post(`${API_PREFIX}repairOrphans`))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.repairedCount, 1, JSON.stringify(body))
    assert.equal(body.repaired[0].sessionId, orphanId)
    assert.ok(ws.sessionIds.includes(orphanId), `应回到记账，实际 ${JSON.stringify(ws.sessionIds)}`)
  })
  await t.test('修复是幂等的（再跑一次不再报）', async () => {
    const body1 = await (await list.fetch(post(`${API_PREFIX}list`))).json()
    assert.deepEqual(body1.orphans, [], '修复后不应再有孤立会话')
    const res2 = await repair.fetch(post(`${API_PREFIX}repairOrphans`))
    const body2 = await res2.json()
    assert.equal(body2.repairedCount, 0)
    assert.equal(body2.failedCount, 0)
  })
  await t.test('修复不会破坏已有记账', async () => {
    assert.ok(ws.sessionIds.includes(ownedId))
  })

  process.env.DSH_SESSION_ARCHIVE_ROOT = DEFAULT_ARCHIVE_ROOT
})

test("[4h] ★ 回收站条目也要有名称（回归：回收站里没有名称）", async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'sa-trash-title-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  process.env.DSH_SESSION_ARCHIVE_ROOT = join(sandbox, 'archive')
  const sessionsRoot = join(sandbox, 'sessions')
  const cwd = '/home/user/workspace/demo'
  const liveId = 'session-livetitle-0000-0000-0000-000000000001'
  const coldId = 'session-coldtitle-0000-0000-0000-000000000002'
  for (const id of [liveId, coldId]) {
    const d = join(sessionsRoot, projectKey(cwd), id)
    await mkdir(d, { recursive: true })
    await writeFile(join(d, 'session.v3.jsonl.zstd'), 'x'.repeat(32), 'utf8')
  }
  const headers = [
    { id: liveId, cwd, createdAt: 2, updatedAt: 2 },
    { id: coldId, cwd, createdAt: 1, updatedAt: 1 },
  ]

  const { ctx, registered, cacheDeleteCalls } = createMockContext({
    registry: { state: { archivedSessionIds: [liveId, coldId] } },
    workspaces: [],
    // liveId 是实时会话；coldId 是冷会话
    sessions: { list: () => [{ header: headers[0] }], get: (id) => (id === liveId ? { id, header: headers[0] } : undefined) },
    persistence: { list: async () => headers.map((header) => ({ header })), root: sessionsRoot },
    sessionTitle: { get: (session) => (session?.id === liveId ? { title: '实时会话标题' } : undefined) },
    sessionQuery: {
      async observeSession(id) {
        return {
          projections: { values: { title: id === coldId ? '冷会话标题' : null } },
          [Symbol.dispose]() {},
        }
      },
    },
  })
  apply(ctx)
  const del = registered.find((r) => r.path === `${API_PREFIX}delete`)
  const trash = registered.find((r) => r.path === `${API_PREFIX}trash`)

  await t.test('删除实时会话', async () => {
    const res = await del.fetch(postJson(`${API_PREFIX}delete`, { sessionId: liveId }))
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()))
  })
  await t.test('删除冷会话', async () => {
    const res = await del.fetch(postJson(`${API_PREFIX}delete`, { sessionId: coldId }))
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()))
  })
  await t.test('★ 回收站里两条都带名称（实时走 sessionTitle、冷走 observeSession）', async () => {
    const body = await (await trash.fetch(post(`${API_PREFIX}trash`))).json()
    const byId = Object.fromEntries(body.entries.map((e) => [e.sessionId, e]))
    assert.equal(byId[liveId].title, '实时会话标题', `实时会话标题丢失：${JSON.stringify(byId[liveId])}`)
    assert.equal(byId[coldId].title, '冷会话标题', `冷会话标题丢失：${JSON.stringify(byId[coldId])}`)
  })
  await t.test('★ 删除流程未调用投影缓存 delete（否则会毁掉标题投影）', async () => {
    assert.deepEqual(cacheDeleteCalls, [],
      '删除不得清投影缓存 —— 那一行里还存着 title，清掉会让侧边栏名称退化')
  })

  process.env.DSH_SESSION_ARCHIVE_ROOT = DEFAULT_ARCHIVE_ROOT
})

test("[4g] ★ 冷会话标题回填（回归：循环「归档→删除→恢复」后标题丢失）", async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'sa-title-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  process.env.DSH_SESSION_ARCHIVE_ROOT = join(sandbox, 'archive')
  const sessionsRoot = join(sandbox, 'sessions')
  const cwd = '/home/user/workspace/demo'
  const ids = ['session-titleA-0000-0000-0000-000000000001',
    'session-titleB-0000-0000-0000-000000000002']
  for (const id of ids) {
    const d = join(sessionsRoot, projectKey(cwd), id)
    await mkdir(d, { recursive: true })
    await writeFile(join(d, 'session.v3.jsonl.zstd'), 'x', 'utf8')
  }
  const headers = ids.map((id, i) => ({ id, cwd, createdAt: 10 - i, updatedAt: 10 - i }))

  const observed = []
  const sessionQuery = {
    async observeSession(id) {
      observed.push(id)
      if (id === ids[1]) throw new Error('corrupt log')
      return {
        header: headers[0],
        projections: { asOfSeq: 1, values: { title: '会话标题 A' } },
        [Symbol.dispose]() { /* 释放 */ },
      }
    },
  }

  const { ctx, registered } = createMockContext({
    registry: { state: { archivedSessionIds: [...ids] } },
    workspaces: [],
    sessions: { list: () => [], get: () => undefined },
    persistence: { list: async () => headers.map((header) => ({ header })), root: sessionsRoot },
    sessionQuery,
  })
  apply(ctx)
  const list = registered.find((r) => r.path === `${API_PREFIX}list`)

  await t.test('★ 冷会话也能拿到标题（不再只认实时会话）', async () => {
    const body = await (await list.fetch(post(`${API_PREFIX}list`))).json()
    const byId = Object.fromEntries(body.items.map((i) => [i.sessionId, i]))
    assert.equal(byId[ids[0]].title, '会话标题 A', `冷会话应回填标题，实际 ${JSON.stringify(byId[ids[0]])}`)
  })
  await t.test('sources 区分"实时标题数"与"回填查询数"', async () => {
    const body = await (await list.fetch(post(`${API_PREFIX}list`))).json()
    assert.equal(body.sources.titlesLiveOnly, 0, '本场景没有实时会话')
    assert.ok(body.sources.titleLookups >= 1)
  })
  await t.test('单个会话观测失败不影响整体（fail-soft）', async () => {
    const body = await (await list.fetch(post(`${API_PREFIX}list`))).json()
    const byId = Object.fromEntries(body.items.map((i) => [i.sessionId, i]))
    assert.equal(byId[ids[1]].title, null, '取不到标题应为 null，而不是让整次 list 失败')
    assert.equal(body.items.length, 2)
  })
  await t.test('确实查询了这些冷会话（每次 list 各观测一次；宿主侧有 revision 缓存）', async () => {
    assert.deepEqual([...new Set(observed)].sort(), [...ids].sort())
  })
  await t.test('sessionQuery 不可用时降级（不回填、不报错）', async () => {
    const { ctx: ctx2, registered: reg2 } = createMockContext({
      registry: { state: { archivedSessionIds: [ids[0]] } },
      workspaces: [],
      sessions: { list: () => [], get: () => undefined },
      persistence: { list: async () => [{ header: headers[0] }], root: sessionsRoot },
    })
    apply(ctx2)
    const route2 = reg2.find((r) => r.path === `${API_PREFIX}list`)
    const res = await route2.fetch(post(`${API_PREFIX}list`))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.items[0].title, null, '无 sessionQuery 时应降级为 null')
    assert.equal(body.sources.titleLookups, 0)
  })

  process.env.DSH_SESSION_ARCHIVE_ROOT = DEFAULT_ARCHIVE_ROOT
})

test("[5] 生命周期：必须持有并撤销 disposer", async (t) => {
  const { ctx, effects, registered } = createMockContext()
  apply(ctx)
  await t.test('注册了 1 个 ctx.effect 用于清理', () => assert.equal(effects.length, 1))
  const cleanup = effects[0]()
  await t.test('清理函数可调用', () => assert.equal(typeof cleanup, 'function'))
  await t.test('调用清理前路由未被标记撤销', () => {
    assert.ok(registered.every((r) => r.__disposed !== true))
  })
  cleanup()
  await t.test('调用清理后每条路由都被撤销（无残留）', () => {
    assert.ok(registered.every((r) => r.__disposed === true), '存在未撤销的路由')
  })
})

test("[6] connection.fetch 不可用时：只告警，不抛错", async (t) => {
  const { ctx, logs } = createMockContext({ withConnection: false })
  let threw = null
  try {
    apply(ctx)
  } catch (error) {
    threw = error
  }
  await t.test('apply 未抛错（不影响 DSH 启动）', () => assert.equal(threw, null, String(threw)))
  await t.test('留下了明确告警', () => assert.ok(logs.warn.some((m) => m.includes('connection.fetch 不可用'))))
})

test("[7] 不变量：宿主半边不触碰原生服务替换", async (t) => {
  const { ctx, logs } = createMockContext()
  apply(ctx)
  await t.test('挂载日志声明"不替换任何原生服务"', () => {
    assert.ok(logs.info.some((m) => m.includes('不替换任何原生服务')))
  })
  await t.test('插件名与包名一致', () => assert.equal(name, '@lakersoul/dsh-session-archive'))
})

test("[8] P3 端到端：真实临时目录 + 隔离回收站根", async (t) => {
  // 把回收站根指到临时目录，绝不碰使用者真实的 ~/.dsh/session-archive
  const sandbox = await mkdtemp(join(tmpdir(), 'sa-e2e-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  process.env.DSH_SESSION_ARCHIVE_ROOT = join(sandbox, 'archive')

  const sessionsRoot = join(sandbox, 'sessions')
  const cwd = '/home/user/workspace/demo'
  const sessionId = 'session-40e1e744-f81a-4209-b840-e443b982d289'
  const projectDir = join(sessionsRoot, projectKey(cwd))
  const sessionDir = join(projectDir, sessionId)
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, 'session.v3.jsonl.zstd'), 'x'.repeat(64), 'utf8')
  await writeFile(join(sessionDir, 'session.lock'), '', 'utf8')

  const header = { id: sessionId, cwd, createdAt: 1700000000000, updatedAt: 1700000001000 }

  const { ctx, registered, setStateCalls } = createMockContext({
    registry: { state: { archivedSessionIds: [sessionId] } },
    sessions: { list: () => [], get: () => undefined },
    persistence: { list: async () => [{ header }], root: sessionsRoot },
  })
  apply(ctx)
  const del = registered.find((r) => r.path === `${API_PREFIX}delete`)
  const trash = registered.find((r) => r.path === `${API_PREFIX}trash`)
  const restore = registered.find((r) => r.path === `${API_PREFIX}restore`)
  const purge = registered.find((r) => r.path === `${API_PREFIX}purge`)

  await t.test('删除成功：会话目录已移入回收站', async () => {
    const res = await del.fetch(postJson(`${API_PREFIX}delete`, { sessionId }))
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()))
    assert.equal(existsSync(sessionDir), false, '原目录应已消失')
  })
  await t.test('★ 幽灵防治：已从归档集合移除（走 registry 串行队列）', async () => {
    assert.equal(setStateCalls.length, 1)
    assert.deepEqual(setStateCalls[0].archivedSessionIds, [])
  })
  await t.test('回收站列表能看到该条目，且两种体积语义都正确', async () => {
    const body = await (await trash.fetch(post(`${API_PREFIX}trash`))).json()
    assert.equal(body.entries.length, 1)
    assert.equal(body.entries[0].sessionId, sessionId)
    // 入站时记录的原始体积（不含 sidecar）
    assert.equal(body.entries[0].recordedSizeBytes, 64)
    // 当前实际占用（含 sidecar 元数据）—— 必然大于原始体积
    assert.ok(body.entries[0].sizeBytes > 64, `实际占用应含元数据，得到 ${body.entries[0].sizeBytes}`)
    assert.equal(body.entries[0].cwd, cwd)
  })
  await t.test('恢复：文件回到原位', async () => {
    const res = await restore.fetch(postJson(`${API_PREFIX}restore`, { sessionId }))
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()))
    assert.equal(existsSync(join(sessionDir, 'session.v3.jsonl.zstd')), true)
  })
  await t.test('删除后再删一次 → 明确报错（不是静默成功）', async () => {
    const first = await del.fetch(postJson(`${API_PREFIX}delete`, { sessionId }))
    assert.equal(first.status, 200)
    const second = await del.fetch(postJson(`${API_PREFIX}delete`, { sessionId }))
    assert.ok(second.status >= 400, `第二次应报错，实际 ${second.status}`)
  })
  await t.test('彻底清除：条目消失', async () => {
    const res = await purge.fetch(postJson(`${API_PREFIX}purge`, { sessionId }))
    assert.equal(res.status, 200)
    const body = await (await trash.fetch(post(`${API_PREFIX}trash`))).json()
    assert.deepEqual(body.entries, [])
  })

  process.env.DSH_SESSION_ARCHIVE_ROOT = DEFAULT_ARCHIVE_ROOT
})

test('投影缓存残留扫描只列孤儿，显式清理不误删正文/live/回收站缓存', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'sa-cache-'))
  t.after(async () => {
    process.env.DSH_SESSION_ARCHIVE_ROOT = DEFAULT_ARCHIVE_ROOT
    await rm(sandbox, { recursive: true, force: true })
  })
  process.env.DSH_SESSION_ARCHIVE_ROOT = join(sandbox, 'archive')
  const sessionsRoot = join(sandbox, 'sessions')
  const cwd = '/home/user/workspace/demo'
  const trashedId = 'session-cache-trashed-0001'
  const persistedId = 'session-cache-persisted-0001'
  const liveId = 'session-cache-live-0001'
  const orphanA = 'session-cache-orphan-0001'
  const orphanB = 'session-cache-orphan-0002'
  const trashedDir = join(sessionsRoot, projectKey(cwd), trashedId)
  await mkdir(trashedDir, { recursive: true })
  await writeFile(join(trashedDir, 'session.v3.jsonl.zstd'), 'x'.repeat(64), 'utf8')
  let persistedHeaders = [hdr(trashedId, { cwd }), hdr(persistedId)]

  const { ctx, registered, services } = createMockContext({
    archivedSessionIds: [trashedId],
    sessions: { list: () => [{ header: hdr(liveId) }], get: () => undefined },
    persistence: { list: async () => persistedHeaders.map((header) => ({ header })), root: sessionsRoot },
  })
  const record = () => ({ identity: { formatVersion: 4 }, rows: { title: { ver: 1, seq: 0, val: 'x' } } })
  const { rows, deleted } = installProjectionCacheTable(services, {
    [trashedId]: record(),
    [persistedId]: record(),
    [liveId]: record(),
    [orphanA]: record(),
    [orphanB]: record(),
  })
  apply(ctx)
  const del = registered.find((r) => r.path === `${API_PREFIX}delete`)
  const scanRoute = registered.find((r) => r.path === `${API_PREFIX}cacheResidue`)
  const cleanupRoute = registered.find((r) => r.path === `${API_PREFIX}purgeCacheResidue`)

  await t.test('移入回收站不清投影缓存', async () => {
    const res = await del.fetch(postJson(`${API_PREFIX}delete`, { sessionId: trashedId }))
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body))
    persistedHeaders = persistedHeaders.filter((header) => header.id !== trashedId)
    assert.deepEqual(deleted, [], '移入回收站不应调用缓存 delete')
    assert.equal(rows.has(trashedId), true)
  })

  await t.test('只读扫描只列出没有正文、live 或回收站保护的缓存', async () => {
    const res = await scanRoute.fetch(post(`${API_PREFIX}cacheResidue`))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.supported, true)
    assert.equal(body.scanned, 5)
    assert.deepEqual(body.items.map((item) => item.sessionId).sort(), [orphanA, orphanB].sort())
    assert.equal(body.summary.count, 2)
    assert.equal(body.summary.bytes, body.items.reduce((sum, item) => sum + item.bytes, 0))
  })

  await t.test('清理接口必须显式给 sessionIds', async () => {
    const res = await cleanupRoute.fetch(postJson(`${API_PREFIX}purgeCacheResidue`, {}))
    assert.equal(res.status, 400)
    assert.deepEqual(deleted, [])
  })

  await t.test('显式清理只删除孤儿缓存，其余全部跳过', async () => {
    const res = await cleanupRoute.fetch(postJson(`${API_PREFIX}purgeCacheResidue`, {
      sessionIds: [orphanA, persistedId, liveId, trashedId, 'session-cache-missing'],
    }))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.supported, true)
    assert.equal(body.removedCount, 1)
    assert.equal(body.removed[0].sessionId, orphanA)
    assert.equal(body.skippedCount, 4)
    assert.equal(body.failedCount, 0)
    const reasons = Object.fromEntries(body.skipped.map((item) => [item.sessionId, item.reason]))
    assert.equal(reasons[persistedId], 'session-exists-or-trashed')
    assert.equal(reasons[liveId], 'session-exists-or-trashed')
    assert.equal(reasons[trashedId], 'session-exists-or-trashed')
    assert.equal(reasons['session-cache-missing'], 'cache-not-found')
    assert.deepEqual(deleted, [orphanA])
    assert.deepEqual([...rows.keys()].sort(), [liveId, persistedId, orphanB, trashedId].sort())
  })

  await t.test('清理后只剩另一个孤儿', async () => {
    const res = await scanRoute.fetch(post(`${API_PREFIX}cacheResidue`))
    const body = await res.json()
    assert.equal(body.summary.count, 1)
    assert.equal(body.items[0].sessionId, orphanB)
  })
})

test('永久清除成功后清理对应投影缓存；移入回收站时保留', async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'sa-cache-purge-'))
  t.after(async () => {
    process.env.DSH_SESSION_ARCHIVE_ROOT = DEFAULT_ARCHIVE_ROOT
    await rm(sandbox, { recursive: true, force: true })
  })
  process.env.DSH_SESSION_ARCHIVE_ROOT = join(sandbox, 'archive')
  const sessionsRoot = join(sandbox, 'sessions')
  const cwd = '/home/user/workspace/demo'
  const sessionId = 'session-cache-purge-0001'
  const dir = join(sessionsRoot, projectKey(cwd), sessionId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v3.jsonl.zstd'), 'x'.repeat(64), 'utf8')
  let persistedHeaders = [hdr(sessionId, { cwd })]

  const { ctx, registered, services } = createMockContext({
    archivedSessionIds: [sessionId],
    sessions: { list: () => [], get: () => undefined },
    persistence: { list: async () => persistedHeaders.map((header) => ({ header })), root: sessionsRoot },
  })
  const record = () => ({ identity: { formatVersion: 4 }, rows: { title: { ver: 1, seq: 0, val: 'x' } } })
  const { table, rows, deleted } = installProjectionCacheTable(services, { [sessionId]: record() })
  // 走真实宿主优先的 storageDomain.get('session_projcache') 路径。
  services.storageDomain = {
    get: (name) => (name === 'session_projcache'
      ? { table: (tableName) => (tableName === 'sessions' ? table : undefined) }
      : undefined),
  }
  apply(ctx)
  const del = registered.find((r) => r.path === `${API_PREFIX}delete`)
  const purge = registered.find((r) => r.path === `${API_PREFIX}purge`)
  const scanRoute = registered.find((r) => r.path === `${API_PREFIX}cacheResidue`)

  const delRes = await del.fetch(postJson(`${API_PREFIX}delete`, { sessionId }))
  const delBody = await delRes.json()
  assert.equal(delRes.status, 200, JSON.stringify(delBody))
  persistedHeaders = []
  assert.equal(rows.has(sessionId), true, '移入回收站时应保留缓存')
  assert.deepEqual(deleted, [])

  const before = await (await scanRoute.fetch(post(`${API_PREFIX}cacheResidue`))).json()
  assert.deepEqual(before.items, [], '回收站中的会话缓存受保护，不应列为残留')

  const res = await purge.fetch(postJson(`${API_PREFIX}purge`, { sessionId }))
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.purged, true)
  assert.equal(body.cacheCleanup?.supported, true)
  assert.equal(body.cacheCleanup?.removedCount, 1)
  assert.equal(body.cacheCleanup?.removed?.[0]?.sessionId, sessionId)
  assert.equal(rows.has(sessionId), false, '永久清除后对应缓存应被删除')
  assert.deepEqual(deleted, [sessionId])
})

test('cacheResidue 在宿主未暴露投影缓存表时明确返回 supported:false', async () => {
  const { ctx, registered } = createMockContext()
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}cacheResidue`)
  const res = await route.fetch(post(`${API_PREFIX}cacheResidue`))
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.supported, false)
  assert.deepEqual(body.items, [])
})

after(() => removeTempDir(DEFAULT_ARCHIVE_ROOT))
