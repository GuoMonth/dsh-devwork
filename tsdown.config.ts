import { readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { defineConfig } from 'tsdown'
import type { TsdownPlugin } from 'tsdown'
import { array, parseJson, record, string } from './scripts/data.mts'

/**
 * Shared browser platform modules supplied by DeepSeek Harness 0.4.0-rc.1's
 * module loader (`@deepseek-ai/dsh-client-web/src/platform`).
 */
const PLATFORM_MODULES: readonly string[] = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

function stripClientSuffix(specifier: string): string {
  return specifier.endsWith('/client') ? specifier.slice(0, -'/client'.length) : specifier
}

function readPackageClientManifest(): { readonly name: string; readonly external: readonly string[] } {
  const manifest = record(parseJson(readFileSync(new URL('./package.json', import.meta.url), 'utf8')))
  const name = string(manifest.name)
  const dsh = manifest.dsh === undefined ? undefined : record(manifest.dsh)
  const client = dsh?.client === undefined ? undefined : record(dsh.client)
  const external = client?.external === undefined ? [] : array(client.external).map(item => string(item))
  return { name, external }
}

const manifest = readPackageClientManifest()
const requestedExternals = new Set<string>([...PLATFORM_MODULES, ...manifest.external])
const isClientExternal = (specifier: string): boolean =>
  requestedExternals.has(specifier) || requestedExternals.has(stripClientSuffix(specifier))

const nodeEnv = process.env.NODE_ENV ?? 'production'

/**
 * Build-time purity gate matching DeepSeek Harness's `tsdown.client.ts`:
 * prevents Node/Host modules and undeclared `@deepseek-ai/*` value imports
 * from leaking into the browser closure-factory artifact.
 */
function clientBundlePurityPlugin(packageId: string): TsdownPlugin {
  return {
    name: 'dsh-client-bundle-purity',
    resolveId(source: string) {
      if (isBuiltin(source) || source.startsWith('node:')) {
        throw new Error(`client bundle purity (${packageId}): Node builtin "${source}" cannot be imported into lib/client.js`)
      }
      if (!source.startsWith('@deepseek-ai/')) return null
      if (isClientExternal(source)) return null
      throw new Error(
        `client bundle purity (${packageId}): "${source}" is not in the DSH platform client externals or dsh.client.external; `
        + 'declare a non-default module request or collaborate through Cordis services',
      )
    },
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue
        for (const imported of [...output.imports, ...output.dynamicImports]) {
          if (isBuiltin(imported) || imported.startsWith('node:')) {
            throw new Error(`client bundle purity (${packageId}): emitted chunk "${output.fileName}" imports Node builtin "${imported}"`)
          }
        }
      }
    },
  }
}

/**
 * Single-root tsdown configuration for `@guosheng_047/dsh-devwork`.
 *
 * Host and Client TypeScript programs compile to `lib/` (`.js` + `.d.ts`) via
 * `tsc -b tsconfig.host.json tsconfig.client.json`. This bundle pass packages
 * the compiled Client entry (`lib/client/index.js`) into DeepSeek Harness's
 * official browser closure-factory artifact (`lib/client.js` + `lib/client.js.map`),
 * matching `deepseek-harness/packages/client/tsdown.client.ts`.
 */
export default defineConfig({
  name: `${manifest.name}/client`,
  entry: { client: 'lib/client/index.js' },
  outDir: 'lib',
  tsconfig: 'tsconfig.client.json',
  format: 'cjs',
  platform: 'neutral',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  sourcemap: true,
  minify: { compress: false, mangle: false },
  clean: false,
  logLevel: 'warn',
  failOnWarn: true,
  deps: {
    neverBundle: isClientExternal,
    alwaysBundle: (specifier: string) => !isClientExternal(specifier),
  },
  inputOptions: {
    platform: 'browser',
    resolve: {
      conditionNames: [
        nodeEnv === 'development' ? 'development' : 'production',
        'browser',
        'import',
        'module',
        'default',
      ],
    },
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(nodeEnv),
    'import.meta.env.MODE': JSON.stringify(nodeEnv),
    'import.meta.env': JSON.stringify({ MODE: nodeEnv }),
  },
  plugins: [clientBundlePurityPlugin(manifest.name)],
  outputOptions: {
    entryFileNames: 'client.js',
    sourcemapExcludeSources: false,
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => {`,
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: 'return module.exports; } });',
  },
})
