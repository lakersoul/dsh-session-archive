import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply, API_PREFIX } from '../lib/index.js'

const root = mkdtempSync(join(tmpdir(), 'sa-owner-test-'))
process.env.DSH_SESSION_ARCHIVE_ROOT = root
after(() => rmSync(root, { recursive: true, force: true }))

for (const status of ['idle', 'running']) {
  test(`Agent 持有会话在磁盘操作前被拒绝（${status}）`, async () => {
    const routes = new Map()
    let persistenceEnumerated = false
    const services = {
      connection: { fetch: { register: route => { routes.set(route.path, route); return () => {} } } },
      sessionData: {},
      agents: { get: () => ({ status }) },
      sessions: { get: () => ({ header: { id: 'owned-session' } }) },
      sessionPersistence: { list: () => { persistenceEnumerated = true; return [] } },
    }
    apply({ get: key => services[key], logger: { info() {}, warn() {}, error() {} }, effect() {} })
    const response = await routes.get(API_PREFIX + 'delete').fetch(new Request('http://localhost/api/sessionArchive.delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'owned-session' }),
    }))
    assert.equal(response.status, 409)
    assert.match((await response.json()).detail, /运行时智能体持有/)
    assert.equal(persistenceEnumerated, false, 'refuse before touching session persistence or disk')
  })
}
