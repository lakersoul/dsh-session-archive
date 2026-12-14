import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Resolve the DSH CLI entrypoint: explicit DSH_BIN, then ~/.local/bin/dsh,
 * then a PATH-resolved `dsh`.
 * @returns {string}
 */
export function resolveDshBin() {
  const candidates = [
    process.env.DSH_BIN,
    join(homedir(), '.local', 'bin', 'dsh'),
  ].filter(Boolean)
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return 'dsh'
}

/**
 * Build a cross-platform invocation for the resolved DSH CLI. A `.js` entry
 * runs through the current Node binary; on Windows a non-JS command (for
 * example the npm `dsh.cmd` shim) runs through the shell.
 * @param {string[]} args
 * @returns {{command: string, args: string[], shell: boolean}}
 */
export function dshInvocation(args) {
  const bin = resolveDshBin()
  const isJs = bin.endsWith('.js')
  return {
    command: isJs ? process.execPath : bin,
    args: [...(isJs ? [bin] : []), ...args],
    shell: !isJs && process.platform === 'win32',
  }
}

/**
 * @param {string[]} args
 * @param {import('node:child_process').SpawnSyncOptionsWithStringEncoding} [options]
 */
export function runDshSync(args, options = {}) {
  const invocation = dshInvocation(args)
  return spawnSync(invocation.command, invocation.args, {
    encoding: 'utf8',
    shell: invocation.shell,
    ...options,
  })
}

/** @returns {string|null} */
export function readDshVersion() {
  const result = runDshSync(['--version'], { timeout: 30_000 })
  if (result.status !== 0) return null
  return (result.stdout ?? '').trim().split(/\s+/)[0] ?? null
}
