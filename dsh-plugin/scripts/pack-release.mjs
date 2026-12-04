import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runtimeAdditions, runtimeFiles, runtimeSourcePath } from './runtime-files.mjs'
import { runNpm, stageDependencies } from './stage-dependencies.mjs'

const pluginRoot = realpathSync(new URL('..', import.meta.url))
const scripts = join(pluginRoot, 'scripts')
const sourceRoot = dirname(pluginRoot)
const digest = (data) => createHash('sha256').update(data).digest('hex')
export const displayFiles = ['icon.png', 'icon.svg', 'locale/en.json', 'locale/zh.json']

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.signal})\n${result.stderr}${result.stdout}`)
  return result.stdout
}

export function packRelease(destination, { version, payloadMarker } = {}) {
  destination = resolve(destination)
  mkdirSync(destination, { recursive: true })
  const stage = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-penx-pack-'))
  try {
    function write(relative, data) {
      const file = join(stage, relative)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, data)
    }

    const payload = new Map()
    for (const relative of runtimeFiles) {
      const filename = runtimeSourcePath(sourceRoot, relative)
      if (realpathSync(filename) !== filename) throw new Error(`runtime file must not be a symlink: ${relative}`)
      payload.set(relative, readFileSync(filename))
    }
    for (const [relative, input] of Object.entries(runtimeAdditions)) {
      payload.set(relative, readFileSync(join(scripts, input)))
    }
    if (payloadMarker) payload.set('SKILL.md', Buffer.concat([payload.get('SKILL.md'), Buffer.from(`\n${payloadMarker}\n`)]))
    const hashes = []
    for (const [relative, data] of payload) {
      write(`runtime/${relative}`, data)
      hashes.push([relative, digest(data)])
    }
    write('runtime/manifest.json', `${JSON.stringify({ key: digest(JSON.stringify(hashes)) })}\n`)

    const sourceManifest = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'))
    const lock = JSON.parse(readFileSync(join(pluginRoot, 'package-lock.json'), 'utf8'))
    const dependencyFiles = stageDependencies(stage, sourceManifest, lock)
    const manifest = { ...sourceManifest, bundleDependencies: Object.keys(sourceManifest.dependencies) }
    delete manifest.scripts
    delete manifest.devDependencies
    if (version) manifest.version = version
    write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
    const readme = readFileSync(join(scripts, 'README.npm.md'), 'utf8')
    write('README.md', readme.replaceAll('dsh-penx-VERSION.tgz', `dsh-penx-${manifest.version}.tgz`).replaceAll('dsh-penx@VERSION', `dsh-penx@${manifest.version}`))
    write('LICENSE', readFileSync(join(sourceRoot, 'LICENSE')))
    write('THIRD_PARTY.md', readFileSync(join(sourceRoot, 'release/THIRD_PARTY.md')))
    for (const file of displayFiles) write(file, readFileSync(join(pluginRoot, file)))
    const basePatch = readFileSync(join(pluginRoot, 'cordis.patch.yml'), 'utf8').trimEnd()
    write('cordis.patch.yml', `${basePatch}\n${readFileSync(join(scripts, 'connector.patch.yml'), 'utf8')}`)
    for (const file of ['penx-launcher.mjs', 'runtime-paths.mjs']) {
      write(`scripts/${file}`, readFileSync(join(scripts, file)))
    }
    chmodSync(join(stage, 'scripts/penx-launcher.mjs'), 0o755)
    run(process.execPath, [join(pluginRoot, 'build.mjs'), join(stage, 'lib')], pluginRoot)

    const archiveStage = join(stage, '.release-output')
    mkdirSync(archiveStage)
    const [packed] = JSON.parse(runNpm(['pack', '--json', '--ignore-scripts', '--pack-destination', archiveStage], { cwd: stage }))
    // The build emits shared `lib/chunks/*` files and external source maps, so list
    // whatever the build actually produced instead of a fixed entry list.
    const builtLibraryFiles = []
    const collect = (directory, prefix) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
        if (entry.isDirectory()) collect(join(directory, entry.name), relative)
        else builtLibraryFiles.push(`lib/${relative}`)
      }
    }
    collect(join(stage, 'lib'), '')
    const allowed = [
      'README.md', 'LICENSE', 'THIRD_PARTY.md', 'cordis.patch.yml', 'package.json', ...displayFiles,
      ...builtLibraryFiles,
      'scripts/penx-launcher.mjs', 'scripts/runtime-paths.mjs',
      'runtime/manifest.json', ...Array.from(payload.keys(), (file) => `runtime/${file}`),
      ...dependencyFiles,
    ]
    const wanted = new Set(allowed)
    const present = new Set(packed.files.map(({ path }) => path))
    const extra = [...present].filter(file => !wanted.has(file))
    // npm packlist may prune a dependency's changelog under its own `files`
    // rules. No executable source, asset, license or notice may disappear.
    const missing = allowed.filter(file => !present.has(file) && !/^node_modules\/.+\/changelog(?:\.md)?$/iu.test(file))
    if (extra.length || missing.length) throw new Error(`unexpected npm archive contents\nExtra: ${extra.join(', ')}\nMissing: ${missing.join(', ')}`)
    const path = join(destination, packed.filename)
    copyFileSync(join(archiveStage, packed.filename), path)
    return { ...packed, path }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('usage: npm run pack:release -- /absolute/output-dir')
  const { path } = packRelease(process.argv[2])
  console.log(path)
}
