import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { apply, API_PREFIX } from '../lib/index.js'
import { createMockContext } from './support/mock-context.mjs'
import { makeTempDir, removeTempDir } from './support/temp.mjs'

const root = makeTempDir('sa-owner-test-')
process.env.DSH_SESSION_ARCHIVE_ROOT = root
after(() => removeTempDir(root))

async function requestDelete({ agents, sessionData = {} } = {}) {
  let persistenceEnumerated = false
  const { ctx, registered } = createMockContext({
    archivedSessionIds: [],
    sessionData,
    agents,
    sessions: { get: () => ({ header: { id: 'owned-session' } }) },
    persistence: { list: () => { persistenceEnumerated = true; return [] } },
  })
  apply(ctx)
  const route = registered.find((r) => r.path === `${API_PREFIX}delete`)
  const response = await route.fetch(new Request('http://localhost/api/sessionArchive.delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'owned-session' }),
  }))
  return { response, persistenceEnumerated }
}

for (const status of ['idle', 'running']) {
  test(`Agent 持有会话在磁盘操作前被拒绝（${status}）`, async () => {
    const { response, persistenceEnumerated } = await requestDelete({
      agents: { get: () => ({ status }) },
    })
    assert.equal(response.status, 409)
    const body = await response.json()
    assert.equal(body.error, 'session-agent-owned')
    assert.match(body.detail, /运行时智能体持有/)
    assert.equal(persistenceEnumerated, false, 'refuse before touching session persistence or disk')
  })
}

test('所有权信息不可读时 fail-closed（agents 缺失）', async () => {
  const { response, persistenceEnumerated } = await requestDelete({})
  assert.equal(response.status, 503)
  const body = await response.json()
  assert.equal(body.error, 'session-ownership-unknown')
  assert.equal(persistenceEnumerated, false, 'refuse before touching session persistence or disk')
})

test('所有权信息不可读时 fail-closed（agents.get 抛错）', async () => {
  const { response, persistenceEnumerated } = await requestDelete({
    agents: { get: () => { throw new Error('agents unavailable') } },
  })
  assert.equal(response.status, 503)
  const body = await response.json()
  assert.equal(body.error, 'session-ownership-unknown')
  assert.equal(persistenceEnumerated, false, 'refuse before touching session persistence or disk')
})
