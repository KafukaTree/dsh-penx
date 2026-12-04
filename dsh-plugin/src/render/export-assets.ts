import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { RevisionConflict, withStorageLock } from '../design-storage'
import type { PrepareComponentPreview } from '../host/component-preview'
import { componentExportLabel } from '../host/paths'
import { nextDraftPath } from '../host/workspace'
import { designPath, errorCode, loadDocument, revisionPattern, type JsonObject } from '../mcp-document'
import { componentArtifact } from './component-export'
import { bundleWebFonts, fontFaceCss, selectionText, type FontBundle } from './fonts'
import { frameworkArtifact, type ComponentFramework } from './framework-export'
import { Renderer } from './html'
import { escapeHtml } from './html/geometry'
import { BundleAssets, checkCss, checkStandaloneSvg, externalStyles, portablePage, projectSelections, type ProjectedSelection } from './html/portable'
import { nativeExport } from './native'
import { nativeHtmlFragments, type Fragment } from './native-html'
import { ObservedResources } from './thumbnail-dependencies'

type Format = 'html-css' | 'svg' | 'component'
type Engine = 'pen-html' | 'pen-svg' | 'css-preview' | 'source-svg'
interface ExportedNode {
  id: string; name: string; type: string; engine: Engine; path: string; bytes: number; css?: string; cssBytes?: number
  nodeIds: string[]; warnings: string[]
  controls?: ReturnType<typeof componentArtifact>['controls']
  entry?: ReturnType<typeof frameworkEntry>
}

const baseCss = 'html, body { margin: 0; padding: 0; }\nmain { position: relative; overflow: visible; }'
const stagedDocument = (roots: JsonObject[]) => JSON.stringify({ version: '2.25', children: roots })

function argumentsFor(args: JsonObject) {
  const { file_path, output_directory, expected_revision, node_ids, format = 'html-css', framework } = args
  if (typeof file_path !== 'string' || !file_path.length) throw new Error('file_path must identify a saved .pen file')
  if (typeof expected_revision !== 'string' || !revisionPattern.test(expected_revision)) throw new Error('expected_revision must be the inspected SHA-256 revision')
  if (!Array.isArray(node_ids) || !node_ids.length || node_ids.length > 64 || node_ids.some(id => typeof id !== 'string' || !id.length) || new Set(node_ids).size !== node_ids.length) {
    throw new Error('node_ids must contain 1 to 64 unique, nonempty saved node IDs')
  }
  let out: string | undefined
  if (output_directory !== undefined || format !== 'component') {
    if (typeof output_directory !== 'string' || !isAbsolute(output_directory) || output_directory.includes('\0') ||
      pathComponents(output_directory).some(part => (process.platform === 'win32' ? part.replace(/ +$/u, '') : part) === '..')) {
      throw new Error('output_directory must be an unused absolute directory path without parent traversal')
    }
    out = resolve(output_directory)
    if (out === dirname(out) || isHistoryPath(out)) throw new Error('Choose an unused output directory outside the board history.')
  }
  if (format !== 'html-css' && format !== 'svg' && format !== 'component') throw new Error('format must be html-css, svg, or component')
  if (framework !== undefined && format !== 'component') throw new Error('framework requires format=component')
  if (framework !== undefined && framework !== 'vanilla' && framework !== 'react' && framework !== 'vue') {
    throw new Error('framework must be vanilla, react, or vue')
  }
  return { file: file_path, revision: expected_revision, ids: node_ids as string[], out, format: format as Format,
    framework: format === 'component' ? (framework ?? 'vanilla') as ComponentFramework : undefined }
}

function frameworkEntry(module: string, bytes: number) {
  return { module, bytes, exportName: 'default', import: `import PenXComponent from ${JSON.stringify(module)};` }
}

function pathComponents(file: string) { return file.split(process.platform === 'win32' ? /[/\\]/u : '/') }

function isHistoryPath(file: string) {
  return pathComponents(file).some(part => (process.platform === 'win32' ? part.toLowerCase().replace(/[ .]+$/u, '') : part) === '.penx-history')
}

async function unused(out: string) {
  if (await lstat(out).then(() => true, error => {
    if (errorCode(error) === 'ENOENT') return false
    throw error
  })) throw new Error(`The output directory already exists: ${out}`)
}

async function writeNew(file: string, contents: string) {
  await writeFile(file, contents, { flag: 'wx', mode: 0o600 })
}

// POSIX rename can replace an existing empty directory. Reserve a new one
// exclusively, then publish all files and the manifest in a single rename.
async function publish(folder: string, out: string, signal?: AbortSignal) {
  // Windows directory rename fails if the target already exists. A direct
  // rename fails without replacing an existing directory on that platform.
  if (process.platform === 'win32') {
    signal?.throwIfAborted()
    try { await rename(folder, out) } catch (error) {
      await unused(out)
      throw error
    }
    return
  }
  try { await mkdir(out, { mode: 0o700 }) } catch (error) {
    if (errorCode(error) === 'EEXIST') throw new Error(`The output directory already exists: ${out}`)
    throw error
  }
  try {
    signal?.throwIfAborted()
    await rename(folder, out)
  } catch (error) {
    // rmdir only removes an empty reservation. Preserve concurrently added files.
    await rmdir(out).catch(() => {})
    throw error
  }
}

function vectorSource(node: JsonObject) { return node.type === 'icon' || node.type === 'icon_font' ? 'icon' : 'vector' }

function cssFragment(root: string, selection: ProjectedSelection, assets: BundleAssets, knownVectors: Set<string>,
  sidecarsOnly = false) {
  const { nodeIds, id } = selection
  const renderer = new Renderer(root, { children: [selection.root] }, undefined, {
    annotateNodes: true,
    imageUrl: url => {
      const path = String(url)
      if (!assets.resources.has(path)) throw new Error(`Unresolved offline image in ${id}: ${path}`)
      return path
    },
    vector: (node, svg, available) => {
      const actual = nodeIds.get(String(node.id))!
      if (knownVectors.has(actual)) return svg
      if (!available) {
        if (!sidecarsOnly || vectorSource(node) === 'icon') throw new Error(`No source geometry is available for ${actual} (${node.icon || node.iconFontName || node.type}).`)
        return svg
      }
      const kind = vectorSource(node)
      const src = kind === 'icon' ? String(node.icon || node.iconFontName) : String(node.type)
      const measured = svg.replace(/^<svg\b[^>]*>/u, tag => tag.replace(/\b(width|height)="100%"/gu, (attr, axis: string) => {
        const length = node[axis]
        return typeof length === 'number' && length > 0 ? `${axis}="${length}"` : attr
      }))
      const path = assets.vector(measured, id, actual, kind, src)
      knownVectors.add(actual)
      return `<img src="${path}" alt="" style="display:block; width:100%; height:100%">`
    },
  })
  return renderer.renderNode(selection.root)
}

async function htmlArtifacts(root: string, folder: string, scratch: string, selections: ProjectedSelection[], assets: BundleAssets,
  framework?: ComponentFramework, signal?: AbortSignal) {
  const component = framework !== undefined
  const eligible = selections.filter(s => !s.nativeUnsupported.size)
  let fragments = new Map<string, Fragment>()
  const reasons = new Map<string, string>()
  const fontLinks: string[] = []
  const families: string[] = []
  if (eligible.length) {
    const input = join(folder, '.projection.pen')
    await writeNew(input, stagedDocument(eligible.map(s => s.root)))
    try {
      const native = await nativeHtmlFragments(input, eligible.map(s => ({ id: String(s.root.id), key: s.key, nodeIds: s.nodeIds,
        onUnavailable: (reason: string) => reasons.set(s.id, reason) })), scratch, signal)
      fragments = native.fragments
      fontLinks.push(...native.fontLinks)
      families.push(...native.families)
    } catch (error) {
      signal?.throwIfAborted()
      const reason = error instanceof Error ? error.message : String(error)
      for (const s of eligible) reasons.set(s.id, reason.slice(0, 480))
    } finally { await unlink(input) }
  }
  // Resolve every selection before writing so bundled fonts can reach the stylesheets.
  const prepared = selections.map(selection => {
    signal?.throwIfAborted()
    const { id, key, nodeIds, warnings } = selection
    const native = fragments.get(key)
    const vectors = new Set<string>()
    let rendered: { body: string; css: string } | undefined
    if (native) {
      try { rendered = externalStyles(native.body, component ? native.css : baseCss + '\n' + native.css, key, new Map()) } catch (error) {
        reasons.set(id, error instanceof Error ? error.message : String(error))
      }
      if (rendered) {
        for (const warning of native.warnings ?? []) warnings.add(warning)
        for (const { nodeId, svg } of native.vectors ?? []) {
          const type = selection.types.get(nodeId)
          if (!type || vectors.has(nodeId)) continue
          const kind = vectorSource({ type })
          assets.vector(svg, id, nodeId, kind, 'Pen SVG')
          vectors.add(nodeId)
        }
      }
    }
    const engine: Engine = rendered ? 'pen-html' : 'css-preview'
    if (rendered) {
      const needsVector = [...selection.types].some(([id, type]) => ['path', 'polygon', 'icon', 'icon_font'].includes(type) && !vectors.has(id))
      if (needsVector) cssFragment(root, selection, assets, vectors, true)
    } else {
      const why = [...selection.nativeUnsupported, reasons.get(id)].filter(Boolean).join(' ') || 'Pen returned no verified HTML for this node.'
      warnings.add(`CSS preview fallback for ${id}. ${why}`)
      const body = cssFragment(root, selection, assets, vectors)
      rendered = externalStyles(body, component ? '' : baseCss, key, nodeIds)
    }
    return { selection, rendered, engine }
  })
  const text = selections.map(selection => selectionText(selection.root)).join('\n')
  const fonts = await bundleWebFonts(fontLinks, families, text, assets, signal)
  const faces = fontFaceCss(fonts.faces)
  if (faces) checkCss(faces, true)
  const nodes: ExportedNode[] = []
  for (const { selection, rendered, engine } of prepared) {
    signal?.throwIfAborted()
    const { id, key, name, type, nodeIds, warnings } = selection
    const css = `${key}.css`
    if (component) {
      const managed = framework !== 'vanilla'
      const artifact = componentArtifact(selection, rendered, css, engine === 'pen-html', managed, fonts.faces)
      const path = `${key}.mjs`
      await writeNew(join(folder, css), artifact.css)
      await writeNew(join(folder, path), artifact.module)
      let entry: ExportedNode['entry']
      if (managed) {
        const module = `${key}.${framework}.mjs`
        const wrapper = frameworkArtifact(framework, path)
        await writeNew(join(folder, module), wrapper)
        entry = frameworkEntry(`./${module}`, Buffer.byteLength(wrapper))
      }
      nodes.push({ id, name, type, engine, path, bytes: Buffer.byteLength(artifact.module), css, cssBytes: Buffer.byteLength(artifact.css),
        nodeIds: artifact.nodeIds, controls: artifact.controls, ...(entry && { entry }), warnings: [...warnings] })
    } else {
      const path = selections.length === 1 ? 'index.html' : `${key}.html`
      const html = portablePage(name, `<main>${rendered.body}</main>`, css)
      const stylesheet = faces ? `${faces}\n${rendered.css}` : rendered.css
      await writeNew(join(folder, css), stylesheet)
      await writeNew(join(folder, path), html)
      nodes.push({ id, name, type, engine, path, bytes: Buffer.byteLength(html), css, cssBytes: Buffer.byteLength(stylesheet), nodeIds: [...nodeIds.values()], warnings: [...warnings] })
    }
  }
  if (!component && nodes.length > 1) {
    const items = nodes.map(s => `<li><a href="${s.path}">${escapeHtml(s.name)}</a></li>`).join('\n')
    await writeNew(join(folder, 'index.html'), portablePage('Selected layers', `<nav><ul>${items}</ul></nav>`))
  }
  return { nodes, fonts }
}

async function svgArtifacts(root: string, folder: string, selections: ProjectedSelection[], assets: BundleAssets, keep: Set<string>, signal?: AbortSignal) {
  const nodes: ExportedNode[] = []
  for (const selection of selections) {
    signal?.throwIfAborted()
    const { id, name, type, key, nodeIds, warnings } = selection
    if (selection.nativeUnsupported.size) throw new Error(`${id} cannot be exported as standalone SVG. ${[...selection.nativeUnsupported].join(' ')}`)
    const path = `${key}.svg`
    const out = join(folder, path)
    const input = join(folder, `.${key}.pen`)
    let engine: Engine = 'pen-svg'
    await writeNew(input, stagedDocument([selection.root]))
    try {
      await nativeExport(root, { file: input, out, format: 'SVG', signal })
      const svg = await readFile(out, 'utf8')
      if (checkStandaloneSvg(svg).hasRaster) warnings.add(`The SVG for ${id} contains embedded image content.`)
    } catch (error) {
      signal?.throwIfAborted()
      if (!['path', 'polygon', 'icon', 'icon_font'].includes(String(selection.root.type))) {
        throw new Error(`Standalone SVG for ${id} requires a successful native Pen SVG export. ${error instanceof Error ? error.message : error}`)
      }
      const vectors = new Set<string>()
      cssFragment(root, selection, assets, vectors)
      const resource = [...assets.resources.values()].find(entry => entry.uses.some(use => use.selectionId === id && use.nodeId === id && use.kind !== 'image'))
      if (!resource) throw error
      await writeFile(out, await readFile(join(folder, resource.path)), { mode: 0o600 })
      keep.add(resource.path)
      engine = 'source-svg'
      warnings.add(`Used source SVG geometry for ${id}. ${error instanceof Error ? error.message : error}`)
    } finally { await unlink(input) }
    nodes.push({ id, name, type, engine, path, bytes: (await stat(out)).size, nodeIds: [...nodeIds.values()], warnings: [...warnings] })
  }
  return nodes
}

// Pen registers source geometry for every vector it inlines. Only files the
// artifacts actually reference belong in the published bundle.
async function pruneAssets(folder: string, assets: BundleAssets, keep: Iterable<string>) {
  const referenced = new Set(keep)
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === 'manifest.json') continue
    const text = await readFile(join(folder, entry.name), 'utf8')
    for (const match of text.matchAll(/assets\/[a-f\d]{64}\.[a-z\d]+/giu)) referenced.add(match[0])
  }
  const removed: { path: string; bytes: number }[] = []
  for (const [path, resource] of [...assets.resources]) {
    if (referenced.has(path)) continue
    await rm(join(folder, path), { force: true })
    assets.resources.delete(path)
    removed.push({ path, bytes: resource.bytes })
  }
  for (const [path, font] of [...assets.fonts]) {
    if (referenced.has(path)) continue
    await rm(join(folder, path), { force: true })
    assets.fonts.delete(path)
    removed.push({ path, bytes: font.bytes })
  }
  return { files: removed.length, bytes: removed.reduce((total, item) => total + item.bytes, 0) }
}

async function writePreview(folder: string, modules: readonly string[]) {
  const imports = modules.map((path, index) => `import { mount as mount${index + 1} } from ${JSON.stringify(`./${path}`)};`).join('\n')
  const mounts = modules.map((_, index) => `mount${index + 1}`).join(', ')
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>PenX component preview</title>
<style>html, body { margin: 0; padding: 0; background: #fff; }
main { display: flex; flex-direction: column; align-items: flex-start; gap: 24px; padding: 24px; }
#penx-preview-note { margin: 0; padding: 24px; font: 14px/1.6 system-ui, sans-serif; color: #555; }</style>
</head><body><main id="penx-preview"></main>
<p id="penx-preview-note">This page stays blank when it is opened from file:// because browsers block ES modules there. Serve this folder over HTTP, for example with <code>npx serve .</code>, and reload.</p>
<script type="module">
${imports}
document.getElementById('penx-preview-note')?.remove()
const stage = document.getElementById('penx-preview')
for (const mount of [${mounts}]) {
  try { await mount(stage).ready } catch (error) {
    const note = document.createElement('pre')
    note.style.cssText = 'margin:0;color:#b00'
    note.textContent = String(error && error.message ? error.message : error)
    stage.append(note)
  }
}
</script>
</body></html>
`
  await writeNew(join(folder, 'preview.html'), html)
  return 'preview.html'
}

export async function exportDesignAssets(root: string, args: JsonObject, signal?: AbortSignal, preparePreview?: PrepareComponentPreview) {
  const { file: requested, revision, ids, out: requestedOut, format, framework } = argumentsFor(args)
  signal?.throwIfAborted()
  const { file } = await designPath(requested)
  const document = await loadDocument(file, false, true)
  if (document.revision !== revision) throw new RevisionConflict()
  const requestedParent = dirname(requestedOut ?? file)
  if (requestedOut) {
    await unused(requestedOut)
    await mkdir(requestedParent, { recursive: true })
  }
  const parent = await realpath(requestedParent)
  if (isHistoryPath(parent)) throw new Error('Choose an output directory outside the board history.')
  const stage = await mkdtemp(join(parent, '.penx-assets-'))
  try {
    const folder = join(stage, 'bundle'), scratch = join(stage, 'native')
    await mkdir(join(folder, 'assets'), { recursive: true, mode: 0o700 })
    await mkdir(scratch, { mode: 0o700 })
    const observed = new ObservedResources()
    const assets = new BundleAssets(folder, observed.observe)
    const selections = projectSelections(document.data, file, ids, assets, observed.observe, format === 'component')
    const keep = new Set<string>()
    let fonts: FontBundle = { faces: [], warnings: [] }
    let nodes: ExportedNode[]
    if (format === 'svg') nodes = await svgArtifacts(root, folder, selections, assets, keep, signal)
    else {
      const html = await htmlArtifacts(root, folder, scratch, selections, assets, framework, signal)
      nodes = html.nodes
      fonts = html.fonts
    }
    const preview = format === 'component' ? await writePreview(folder, nodes.map(node => node.path)) : undefined
    const pruned = await pruneAssets(folder, assets, keep)
    const faces = fonts.faces.filter(face => assets.fonts.has(face.path))
    const resources = [...assets.resources.values()]
    const warnings = Array.from(new Set([...nodes.flatMap(node => node.warnings), ...fonts.warnings]))
    const nodeNames = Object.fromEntries(selections.flatMap(selection => [...selection.names]))
    const frameworkInfo = framework && framework !== 'vanilla' ? { framework } : {}
    const manifest = { version: 1, source: basename(file), revision, format, ...frameworkInfo, nodes, resources, warnings,
      issues: assets.issues, nodeNames, ...(faces.length && { fonts: faces }), ...(preview && { preview }) }
    await writeNew(join(folder, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
    const registerPreview = preview && preparePreview ? await preparePreview(folder, preview) : undefined
    const out = await withStorageLock(async () => {
      signal?.throwIfAborted()
      if ((await designPath(requested)).file !== file) throw new RevisionConflict()
      const latest = await loadDocument(file, false, true).catch(() => { throw new RevisionConflict() })
      if (latest.revision !== revision) throw new RevisionConflict()
      if (await realpath(requestedParent) !== parent) throw new Error('The output directory parent changed during export.')
      const before = observed.state()
      const current = new ObservedResources()
      for (const path of before.paths) current.observe(path)
      if (current.state().fingerprint !== before.fingerprint) throw new Error('A local design dependency changed during export. Inspect it and retry.')
      const output = requestedOut ? join(parent, basename(requestedOut))
        : await nextDraftPath(parent, componentExportLabel(file), undefined, '')
      await publish(folder, output, signal)
      return output
    })
    const previewUrl = registerPreview?.(out)
    return { ok: true, file, revision, format, ...frameworkInfo, outputDirectory: out, manifest: join(out, 'manifest.json'),
      ...(format === 'html-css' ? { html: join(out, 'index.html') } : {}), ...(preview && { preview: join(out, preview) }),
      ...(previewUrl && { previewUrl }),
      resourceCount: resources.length, issues: assets.issues, nodeNames,
      ...(faces.length && { fonts: faces }), ...(pruned.files && { pruned }),
      nodes: nodes.map(({ id, name, type, engine, path, bytes, css, cssBytes, nodeIds, controls, entry, warnings: nodeWarnings }) => ({ id, name, type, engine, path: join(out, path), bytes,
        ...(css && { css: join(out, css), cssBytes }), ...(controls && { nodeIds, controls }), warnings: nodeWarnings,
        ...(entry && { entry: frameworkEntry(join(out, entry.module), entry.bytes) }) })),
      warningCount: warnings.length, warnings: warnings.slice(0, 8).map(warning => warning.slice(0, 480)) }
  } finally { await rm(stage, { recursive: true, force: true }) }
}
