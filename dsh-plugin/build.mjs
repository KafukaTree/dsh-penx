/**
 * Build the two halves DSH loads.
 *
 * `lib/index.js`   host half: an ES module the Host imports.
 * `lib/client.js`  client half: a classic script the renderer runs, so it must call
 *                  `window.__ModuleLoader__.load` exactly the way DSH's own client
 *                  bundles do. The CJS body esbuild emits is what runs inside that
 *                  factory, which is why `require("react")` reaches the loader's
 *                  provided `require` instead of the page.
 *
 * The bundled entry points ship external source maps. The three Node entry points share
 * one `chunks/` copy of the common core (code splitting) instead of each inlining
 * it, so a fix lands once and the package stays small enough to read.
 */
import { build } from 'esbuild'
import Ajv from 'ajv'
import standaloneCode from 'ajv/dist/standalone/index.js'
import { ToolSchema } from '@modelcontextprotocol/sdk/types.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const lib = process.argv[2] === undefined ? join(root, 'lib') : resolve(process.argv[2])
// esbuild computes source references relative to its configured output paths.
// Build against a fixed virtual outdir inside the project, then write the bytes
// to the requested directory. A random release staging path never enters a map.
const virtualLib = join(root, 'lib')
await mkdir(lib, { recursive: true })

function normalizeMap(file) {
  const map = JSON.parse(file.text)
  delete map.sourceRoot
  const location = dirname(file.path)
  map.sources = map.sources.map(source => {
    const absoluteSource = resolve(location, source)
    const inProject = relative(root, absoluteSource)
    if (inProject === '..' || inProject.startsWith(`..${sep}`) || isAbsolute(inProject)) {
      throw new Error(`Unexpected non-project source in ${relative(virtualLib, file.path)}: ${source}`)
    }
    return relative(location, absoluteSource).split(sep).join('/')
  })
  return map
}

async function writeOutputs(result) {
  for (const file of result.outputFiles) {
    const target = join(lib, relative(virtualLib, file.path))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, file.path.endsWith('.map') ? `${JSON.stringify(normalizeMap(file))}\n` : file.contents)
  }
}

const nodeBuild = {
  absWorkingDir: root,
  outdir: virtualLib,
  write: false,
  bundle: true,
  charset: 'utf8',
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  logLevel: 'warning',
}

await writeOutputs(await build({
  ...nodeBuild,
  entryPoints: { index: 'src/index.ts', runtime: 'src/runtime.ts' },
}))

await writeOutputs(await build({
  ...nodeBuild,
  entryPoints: { mcp: 'src/mcp.ts', bridge: 'src/host/main.ts', cli: 'src/cli.ts' },
  packages: 'external',
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
}))

// The MCP process can run the same validators without compiling schemas on startup or on its first call.
const contract = JSON.parse(await readFile(join(root, 'src/mcp-tools.json'), 'utf8'))
const tools = ToolSchema.array().parse(contract.tools)
const ajv = new Ajv({ strict: false, useDefaults: true, allErrors: true, ownProperties: true, code: { source: true, lines: true } })
for (const tool of tools) ajv.addSchema(tool.inputSchema, tool.name)
const validatorNames = Object.fromEntries(tools.map(tool => [tool.name, tool.name]))
await writeFile(join(lib, 'mcp-validators.cjs'), standaloneCode(ajv, validatorNames))

const client = await build({
  absWorkingDir: root,
  outdir: virtualLib,
  entryPoints: ['src/client.ts'],
  loader: { '.svg': 'base64' },
  write: false,
  bundle: true,
  charset: 'utf8',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  external: ['react', 'react/jsx-runtime', ...pkg.dsh.client.external],
  sourcemap: true,
  sourcesContent: true,
  logLevel: 'warning',
})

function output(suffix) {
  const file = client.outputFiles.find((candidate) => candidate.path.endsWith(suffix))
  if (!file) throw new Error(`client build produced no ${suffix}`)
  return file
}

// esbuild appends its own sourceMappingURL to the in-memory JS; drop it, because the
// wrapper below writes the final artifact and declares the map itself.
const body = output('.js').text.replace(/\/\/# sourceMappingURL=.*\n?$/u, '')
const map = normalizeMap(output('.js.map'))

// The factory wrapper occupies these lines before the bundled body. The body is
// inserted verbatim (no re-indentation) so generated columns still match the map;
// shifting the map down by the wrapper length keeps every mapping correct.
const preamble = [
  'window.__ModuleLoader__.load({',
  `\tid: ${JSON.stringify(pkg.name)},`,
  '\tfactory: (require) => {',
  '\t\tvar module = { exports: {} };',
  '\t\tvar exports = module.exports;',
]
map.mappings = ';'.repeat(preamble.length) + map.mappings
map.file = 'client.js'

const wrapped = `${preamble.join('\n')}\n${body}\t\treturn module.exports;\n\t}\n});\n//# sourceMappingURL=client.js.map\n`
await writeFile(join(lib, 'client.js'), wrapped)
await writeFile(join(lib, 'client.js.map'), `${JSON.stringify(map)}\n`)
console.log(`Built host, client, bridge, MCP and CLI for ${pkg.name}`)
