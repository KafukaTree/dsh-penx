import { createHash } from 'node:crypto'
import { svgPreview } from '../host/svg-preview'
import { isObject, type JsonObject } from '../mcp-document'

// Pen's raster decoder cannot consume SVG image fills. Keep the verified SVG
// beside its PNG so a Web export can recover the original vector artwork.
export async function prepareSvgPaints(root: JsonObject, assets: ReadonlyMap<string, Buffer>, signal?: AbortSignal) {
  const paints = new Map<string, JsonObject[]>()
  function visit(value: unknown) {
    if (Array.isArray(value)) { for (const child of value) visit(child); return }
    if (!isObject(value)) return
    if (value.type === 'image' && typeof value.url === 'string') {
      const name = value.url.replace(/^\.\//u, '')
      if (/^image-\d+\.svg$/u.test(name) && assets.has(name)) {
        const existing = paints.get(name)
        if (existing) existing.push(value)
        else paints.set(name, [value])
      }
    }
    for (const child of Object.values(value)) visit(child)
  }
  visit(root)
  const previews = new Map<string, Buffer>()
  const originals = new Set<string>()
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  let bytes = 0
  for (const [name, references] of paints) {
    signal?.throwIfAborted()
    const svg = assets.get(name)!
    const png = bytes < 48 * 1024 * 1024 ? await svgPreview(svg) : undefined
    if (!png || bytes + png.length > 48 * 1024 * 1024) continue
    const preview = `${name}.${hash(svg)}.${hash(png)}.png`
    for (const paint of references) paint.url = preview
    originals.add(name)
    previews.set(preview, png)
    bytes += png.length
  }
  return { previews, originals, unavailable: paints.size - previews.size }
}
