/**
 * 默认测试套件清单。
 *
 * test/run.mjs 与 test/coverage.mjs 共用这一份，避免新增套件后覆盖率脚本漏跑
 * 或两边顺序不一致。e2e 不在默认套件内（见 test/e2e-runtime.mjs）。
 */

/** @type {{ label: string, file: string, tier: 'unit' | 'host' }[]} */
export const SUITES = [
  { label: '路径编码（期望值）', file: 'paths.test.mjs', tier: 'unit' },
  { label: '路径编码（自包含磁盘夹具）', file: 'paths.disk.test.mjs', tier: 'unit' },
  { label: '归档列表解析', file: 'archive-list.test.mjs', tier: 'unit' },
  { label: '恢复归档（含并发不丢更新）', file: 'unarchive.test.mjs', tier: 'unit' },
  { label: '回收站纯逻辑（防误删校验/容量策略）', file: 'trash.test.mjs', tier: 'unit' },
  { label: '回收站文件操作（含失败回滚）', file: 'trash-io.test.mjs', tier: 'unit' },
  { label: 'host half apply 冒烟 + P3 端到端', file: 'host.apply.test.mjs', tier: 'unit' },
  { label: '★ 幽灵回归（删除后不再复活）', file: 'ghost-regression.test.mjs', tier: 'unit' },
  { label: 'client bundle 格式与座位契约', file: 'client.test.mjs', tier: 'unit' },
  { label: 'P5 加固（内容完整性/容量拦截/手动清理）', file: 'hardening.test.mjs', tier: 'unit' },
  { label: 'install.mjs 生命周期（沙盒 profile）', file: 'install.test.mjs', tier: 'unit' },
  { label: 'DSH 0.3 智能体所有权保护', file: 'agent-ownership.test.mjs', tier: 'unit' },
  { label: '组装树（隔离 DSH_HOME，真实加载器）', file: 'composition.test.mjs', tier: 'host' },
]
