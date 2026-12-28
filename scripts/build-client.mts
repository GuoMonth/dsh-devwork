import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { build } from 'esbuild'

// DSH 0.4.0-rc.1 serves browser client bundles via `@deepseek-ai/dsh-client-modules`
// as `<script>` closure factories (`window.__ModuleLoader__.load`) at `./lib/client.js`.
const result = await build({
  entryPoints: ['lib/client/index.js'],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  external: ['react'],
  write: false,
})
const output = result.outputFiles[0]
assert.ok(output, 'Missing Client bundle')
assert.ok(!output.text.includes('node:'), 'Host code leaked into Client output')
const factory = [
  "window.__ModuleLoader__.load({id: '@guosheng_047/dsh-devwork', factory(require) {",
  'const module = { exports: {} };',
  output.text,
  'return module.exports;',
  '}});',
  '',
].join('\n')
await writeFile('lib/client.js', factory)
