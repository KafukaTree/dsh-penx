import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'

// Run the npm CLI with Node rather than invoking npm.cmd through a Windows shell.
// npm run supplies npm_execpath. Plain node invocations find the official CLI
// beside Node or npm's executable/shim in PATH (including the Windows MSI layout).
export function npmCli(environment = process.env) {
  const cli = 'node_modules/npm/bin/npm-cli.js'
  const candidates = []
  if (/npm-cli\.js$/iu.test(environment.npm_execpath ?? '')) candidates.push(environment.npm_execpath)
  const nodeBin = dirname(process.execPath)
  for (const directory of [nodeBin, ...(environment.PATH ?? environment.Path ?? '').split(delimiter).filter(Boolean)]) {
    candidates.push(join(directory, cli), resolve(directory, '..', 'lib', cli))
    const npm = join(directory, 'npm')
    if (existsSync(npm)) {
      const target = realpathSync(npm)
      if (/npm-cli\.js$/iu.test(target)) candidates.push(target)
    }
  }
  const found = candidates.find(candidate => existsSync(candidate))
  if (!found) throw new Error('Could not find npm-cli.js. Run through npm run with a supported Node/npm installation.')
  return found
}

export function runNpm(args, { cwd, env = process.env, timeout = 300_000 } = {}) {
  const result = spawnSync(process.execPath, [npmCli(env), ...args], { cwd, env, timeout, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed (${result.status ?? result.signal})\n${result.stderr}${result.stdout}`)
  return result.stdout
}

export function productionPackages(lock) {
  if (lock.lockfileVersion !== 3 || !lock.packages?.['']) throw new Error('Expected a v3 npm lockfile')
  return Object.entries(lock.packages).filter(([relative, info]) => {
    if (!relative || info.dev) return false
    if (!/^node_modules\/(?:@[\w.-]+\/)?[\w.-]+(?:\/node_modules\/(?:@[\w.-]+\/)?[\w.-]+)*$/u.test(relative) ||
        !info.integrity || !info.resolved?.startsWith('https://registry.npmjs.org/') || info.link ||
        info.os || info.cpu || info.libc || info.optional || info.hasInstallScript) {
      throw new Error(`Runtime dependency must be a locked, portable public npm package without install scripts: ${relative}`)
    }
    return true
  })
}

export function stageDependencies(stage, sourceManifest, lock) {
  // A fresh npm ci only materializes registry distributions with checked lockfile
  // integrity, never developer node_modules, browser caches, links, or native builds.
  const packages = productionPackages(lock)
  writeFileSync(join(stage, 'package.json'), JSON.stringify(sourceManifest))
  const lockPath = join(stage, 'package-lock.json')
  writeFileSync(lockPath, JSON.stringify(lock))
  runNpm(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-bin-links', '--registry', 'https://registry.npmjs.org/'], { cwd: stage })
  rmSync(lockPath)
  const modules = join(stage, 'node_modules')
  // npm's generated hidden lock isn't part of the published package.
  rmSync(join(modules, '.package-lock.json'), { force: true })

  const files = []
  function collect(directory, prefix) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relative = `${prefix}/${entry.name}`
      if (entry.isDirectory()) collect(join(directory, entry.name), relative)
      else {
        if (!entry.isFile() || /(?:^|\/)(?:\.local-browsers|\.cache)(?:\/|$)|\.(?:exe|dll|node|dylib|so|asar)$/iu.test(relative)) {
          throw new Error(`Unexpected nonportable runtime dependency entry: ${relative}`)
        }
        files.push(relative)
      }
    }
  }
  collect(modules, 'node_modules')
  for (const [relative, info] of packages) {
    const manifest = JSON.parse(readFileSync(join(stage, relative, 'package.json'), 'utf8'))
    const names = relative.split(/(?:^|\/)node_modules\//u)
    if (manifest.name !== names.at(-1) || manifest.version !== info.version || (!manifest.license && !manifest.licenses)) {
      throw new Error(`Runtime dependency differs from lockfile or has no license declaration: ${relative} (${manifest.name}@${manifest.version})`)
    }
  }
  return files
}
