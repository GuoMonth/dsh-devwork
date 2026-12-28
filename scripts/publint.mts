import { fileURLToPath } from 'node:url'
import { publint } from 'publint'
import type { Message } from 'publint'
import { formatMessage } from 'publint/utils'

/**
 * Browser Client bundles run inside DSH's browser module loader (`window.__ModuleLoader__.load`)
 * rather than Node's ESM loader, so publint's CJS-in-ESM verdict on `./lib/client.js` is a known
 * false positive (matching DeepSeek Harness's own `scripts/publint-browser-format.ts`).
 * All other publint errors and warnings remain fatal.
 */
function isBrowserClientBundleFalsePositive(message: Message): boolean {
  if (message.code !== 'FILE_INVALID_FORMAT') return false
  const filePath = message.args.actualFilePath ?? ''
  return filePath === './lib/client.js' || filePath === 'lib/client.js'
}

const pkgDir = fileURLToPath(new URL('../', import.meta.url))
const { messages, pkg } = await publint({ pkgDir, pack: 'pnpm', strict: true })
const actionable = messages.filter(message => !isBrowserClientBundleFalsePositive(message))

if (actionable.length > 0) {
  for (const message of actionable) {
    console.error(formatMessage(message, pkg) ?? `${message.code}: ${message.path.join('.')}`)
  }
  process.exitCode = 1
} else {
  const skipped = messages.length - actionable.length
  const note = skipped > 0 ? ` (${skipped} known DSH browser closure-factory format notice on ./lib/client.js)` : ''
  console.log(`publint passed${note}`)
}
