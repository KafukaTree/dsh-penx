import { readDesign } from '../design-storage'
import { childNodes, isObject } from '../mcp-document'
import { pencilAsset } from '../pencil-resources'
import { designSystems } from './catalog'

const exampleNames = [
  ['Dashboard — Swiss Clean', 'light', '大画板、白底网格和紧凑的文字层级'],
  ['Dashboard — Terminal Technical Crisp', 'light', '技术信息、单色结构与精细边框'],
  ['Habit Tracker - Bauhaus Digital', 'light', '窄版、几何分区与清楚的内容层级'],
  ['Dashboard — Industrial Technical', 'dark', '高密度技术布局和强调色'],
  ['Dashboard — Elegant Luxury', 'dark', '大留白与精简的视觉层级'],
] as const
async function frameNames(file: string | undefined) {
  const doc = file ? await readDesign(file).catch(() => null) : null
  const nodes = doc ? childNodes(doc.data) : []
  return new Map(nodes.filter(isObject).flatMap(node =>
    node.type === 'frame' && typeof node.id === 'string' && typeof node.name === 'string' ? [[node.name, node.id] as const] : []))
}

export async function templateResources(root: string) {
  const demo = pencilAsset(root, 'data/pencil-demo.pen')
  const [demoFrames, systems] = await Promise.all([frameNames(demo), designSystems(root)])
  const examples = exampleNames.flatMap(([name, appearance, fit]) => {
    const frameId = demoFrames.get(name)
    return frameId ? [{ name, appearance, fit, filePath: demo, frameId }] : []
  })
  const libraries = await Promise.all(systems.map(async ({ id, name, source }) => {
    const exampleFilePath = pencilAsset(root, `data/pencil-${id}.pen`)
    const exampleFrameId = (await frameNames(exampleFilePath)).get('dashboard-utility')
    return {
      name: id === 'shadcn' ? 'Shadcn' : name, filePath: source,
      ...(exampleFrameId && { exampleFilePath, exampleFrameId }),
    }
  }))
  return { source: 'Local Pencil and PenX resources', examples, libraries }
}
