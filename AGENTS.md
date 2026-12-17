# @lakersoul/dsh-session-archive

无构建纯 JS 的 DSH Web 插件（宿主 `lib/index.js` 提供 `/api` 路由，客户端 `lib/client.js` 注册设置页「已归档 / 回收站 / 缓存残留」），负责会话取消归档、软删除至可恢复回收站、恢复/彻底清除、投影缓存残留维护与孤立会话修复。

> 若工作区根目录存在未跟踪的 `AGENTS.local.md`，本地维护会话请一并读取。

## 硬约束

- **绝不 `disabled` 任何原生行**：只消费原生服务，不替换 `workspace` / `session-projection-cache` / `ui-workspace`（`install.mjs` 每次写入前都会校验，违反即非零退出）。
- **不自带更新器、不 DOM 注入**：客户端只注册官方 `settings.section` 座位。
- **删除前必须 `stat` 复核**：目录名须等于 `encodeSegment(id)`、非符号链接、且含规范代际日志；任一不符即拒绝删除（`identity-mismatch`）。
- **绝不静默丢弃回收站条目**：容量/期限超限只提示并拒绝，必须由人显式清理。
- **回收站必须在 `sessions/` 之外**：宿主扫描器不过滤点目录且对重复 session id 抛错。

## 关键实现红线

- **DSH 版本范围写在顶层 `engines.dsh`**（不是 `dsh.engines`）：当前 `>=0.1.5-rc.2 <0.4.0-0`；DSH 0.3 用 `includePrerelease: true` 判断，扩展前先验证对应 DSH 系列（见 `README.md`）。
- **不能修改会话副本 id**：id 内嵌在日志头里，改名会让 `persistence.open` 判为损坏。
- **移入回收站时不要清投影缓存**：缓存行存着 `title`，清掉会导致恢复后的侧边栏标题退化；只有永久清除（purge）才按 id 清理对应缓存。缓存残留清理必须是显式 sessionIds、调用前重新核验仍为孤儿（无持久化正文、无 live、不在回收站），只删 `session_projcache.sessions` 表项。
- **运行态与所有权保护**：DSH 0.3 下若 `sessionData` 存在，删除前须先确认所有权：`agents` 不可读/读取失败时 fail-closed（`session-ownership-unknown`，503）；`agents` 仍持有会话（含空闲态）时拒绝（`session-agent-owned`，409）；两者都必须在磁盘操作前拒绝。传统路径下 `live` ≠ `running`，仅真正运行中拒绝（`session-running`），但读取 `agents` 状态失败同样 fail-closed。
- **删除/恢复必须对称**：删除需 `detachSession` + 触发 `api-session/removed`；恢复需 `attachSession` + 客户端 `sessions.refresh()`。
- **测试隔离与清理**：测试绝不扫描使用者真实 `~/.dsh/sessions`；路径/磁盘测试自建临时夹具，e2e 通过 harness 在隔离 `DSH_HOME` 中创建会话；清理临时目录须使用同步 `rmSync`。

## 开发与验证

- **语法与单测**：`npm run check`、`npm test`（12 套自包含单元/回归测试，不需要安装 DSH；由 `node --test` 直接运行 `node:test` 套件）。
- **宿主组装**：`npm run test:host`（1 套，需要已安装 DSH；在临时 `DSH_HOME` 中用真实加载器装配）。
- **端到端验证**：`npm run e2e`（自行在隔离 `DSH_HOME` 中创建合成会话；需要已安装 DSH，可用 `DSH_BIN` 指定 CLI）。
- **测试环境**：变量与夹具说明见 `README.md`「测试」。
- **改动生效**：改宿主 `lib/*.js` 需重启 DSH；改 `lib/client.js` 需硬刷新页面。
- **DSH 升级适配**：按 `README.md`「版本适配」接口表逐项核对宿主源码，再跑 `npm run e2e` 验证整条链路。
