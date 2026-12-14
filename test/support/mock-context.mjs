/**
 * Shared mock Cordis context used by host-half and route tests.
 *
 * The registry mock mirrors the host's serialized `enqueueOperation` queue and
 * `global.set`/`setState` write pair; workspace entities mirror
 * attachSession/detachSession. Tests can override services through options.
 */

/**
 * @param {object} [options]
 * @param {boolean} [options.withConnection=true]
 * @param {boolean} [options.withState=true]
 * @param {object} [options.registry]
 * @param {object} [options.registryState]
 * @param {string[]} [options.archivedSessionIds]
 * @param {{id?: string, path?: string, sessionIds?: string[]}[]} [options.workspaces]
 * @param {object} [options.sessions]
 * @param {object} [options.persistence]
 * @param {object[]} [options.headers]
 * @param {object} [options.header]
 * @param {string} [options.sessionsRoot]
 * @param {object} [options.sessionTitle]
 * @param {object} [options.sessionQuery]
 * @param {object} [options.agents]
 * @param {object} [options.sessionData]
 */
export function createMockContext(options = {}) {
  const {
    withConnection = true,
    withState = true,
    registry: registryOverride,
    registryState,
    archivedSessionIds,
    workspaces = [],
    sessions,
    persistence,
    headers,
    header,
    sessionsRoot,
    sessionTitle,
    sessionQuery,
    agents,
    sessionData,
  } = options

  const registered = []
  const effects = []
  const logs = { info: [], warn: [], error: [] }
  const emitted = []
  const setStateCalls = []
  const attachCalls = []
  const detachCalls = []
  const cacheDeleteCalls = []

  const state = registryState !== undefined
    ? registryState
    : archivedSessionIds !== undefined
      ? { archivedSessionIds: [...archivedSessionIds] }
      : registryOverride?.state !== undefined
        ? registryOverride.state
        : withState
          ? { archivedSessionIds: ['a', 'b', 'ghost'] }
          : undefined

  const workspaceEntities = workspaces.map((w) => ({
    id: w.id,
    record: { path: w.path, sessionIds: [...(w.sessionIds ?? [])] },
    async attachSession(sessionId) {
      if (!this.record.sessionIds.includes(sessionId)) {
        this.record.sessionIds = [sessionId, ...this.record.sessionIds]
      }
      w.sessionIds = this.record.sessionIds
      attachCalls.push(sessionId)
    },
    async detachSession(sessionId) {
      this.record.sessionIds = this.record.sessionIds.filter((id) => id !== sessionId)
      w.sessionIds = this.record.sessionIds
      detachCalls.push(sessionId)
    },
  }))

  const registry = registryOverride === undefined && !withState
    ? {}
    : {
      ...(registryOverride ?? {}),
      state,
      global: {
        async set(next) { setStateCalls.push(structuredClone(next)) },
      },
      async setState(next) { await this.global.set(next); this.state = next },
      operationTail: Promise.resolve(),
      enqueueOperation(operation) {
        const result = this.operationTail.then(async () => operation())
        this.operationTail = result.then(() => {}, () => {})
        return result
      },
      list: () => workspaceEntities,
      get: (id) => workspaceEntities.find((w) => w.id === id),
      async resolveByPath(path) { return workspaceEntities.find((w) => w.record.path === path) },
    }

  const headerList = headers ?? (header !== undefined ? [header] : [])
  const sessionPersistence = persistence ?? {
    list: async () => headerList.map((h) => ({ header: h })),
    ...(sessionsRoot !== undefined ? { root: sessionsRoot } : {}),
  }
  const projectionCache = {
    table: {
      async delete(id) { cacheDeleteCalls.push(id); return true },
    },
  }
  const services = {
    connection: withConnection
      ? {
        fetch: {
          register(route) {
            registered.push(route)
            return () => { route.__disposed = true }
          },
        },
      }
      : undefined,
    workspaceRegistry: registry,
    sessions: sessions ?? { list: () => [], get: () => undefined },
    sessionPersistence,
    sessionProjectionCache: projectionCache,
    sessionTitle,
    sessionQuery,
    agents,
    sessionData,
  }
  const ctx = {
    logger: {
      info: (m) => logs.info.push(m),
      warn: (m) => logs.warn.push(m),
      error: (m) => logs.error.push(m),
    },
    get: (serviceName) => services[serviceName],
    effect(factory) { effects.push(factory) },
    emit(event, payload) { emitted.push({ event, payload }) },
  }
  return {
    ctx,
    services,
    registered,
    effects,
    logs,
    registry,
    setStateCalls,
    attachCalls,
    detachCalls,
    workspaceEntities,
    cacheDeleteCalls,
    emitted,
    projectionCache,
  }
}
