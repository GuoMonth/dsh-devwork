import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

function isTruthyEnv(value: string | undefined): boolean {
  if (value === undefined) return false
  const normalized = value.trim().toLowerCase()
  return normalized !== '' && normalized !== '0' && normalized !== 'false'
}

function main(): void {
  if (isTruthyEnv(process.env.CI) || process.env.LEFTHOOK === '0' || process.env.npm_command === 'pack') return

  const root = fileURLToPath(new URL('../', import.meta.url))
  const configPath = fileURLToPath(new URL('../lefthook.yml', import.meta.url))
  if (!existsSync(configPath)) return

  const gitCheck = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: root,
    stdio: 'ignore',
  })
  if (gitCheck.status !== 0) return

  const bin = fileURLToPath(new URL(
    process.platform === 'win32' ? '../node_modules/.bin/lefthook.cmd' : '../node_modules/.bin/lefthook',
    import.meta.url,
  ))
  if (!existsSync(bin)) return

  // Keep stdout clean so callers such as `pnpm pack --json` never receive hook banners on stdout.
  const result = spawnSync(bin, ['install'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.status !== 0) {
    if (result.stderr.trim().length > 0) process.stderr.write(result.stderr)
    else if (result.stdout.trim().length > 0) process.stderr.write(result.stdout)
    process.exitCode = result.status ?? 1
  }
}

main()
