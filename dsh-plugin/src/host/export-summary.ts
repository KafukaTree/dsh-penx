import { basename } from 'node:path'

const engineLabels: Record<string, string> = {
  'pen-html': 'pen.dev 原生 HTML', 'css-preview': 'CSS 预览', 'pen-svg': 'pen.dev 原生 SVG', 'source-svg': '源 SVG',
}

const imageIssueReasons: Record<string, string> = {
  'empty-url': '图片地址为空', 'unsupported-embedded': '内嵌图片格式不支持', 'embedded-mismatch': '内嵌图片内容与格式不符',
  remote: '图片是网络地址，离线导出不会下载', 'unsupported-scheme': '图片地址协议不支持', 'missing-base': '相对路径图片找不到画板位置',
  'remote-file': '图片指向非本机文件', 'not-found': '本地图片文件找不到', 'unsupported-type': '图片格式不支持',
  'empty-file': '本地图片文件是空的', 'content-mismatch': '图片内容与扩展名不符', unknown: '图片无法读取',
}

type Layer = (id: string) => string
type WarningFormat = (groups: string[], layer: Layer) => string

const axisLabel = (axis: string) => axis === 'width' ? '宽度' : axis === 'height' ? '高度' : axis
const typeLabel = (type: string) => ({ browser: '浏览器', script: '脚本', shader: 'shader' } as Record<string, string>)[type] ?? type

const reasonTranslations: [RegExp, WarningFormat][] = [
  [/Layer (\S+) uses a shader that needs its original runtime\.?/u, ([id = ''], layer) => `${layer(id)}用了 shader，需要原始运行环境`],
  [/Layer (\S+) is a (\w+) and needs its original runtime\.?/u, ([id = '', type = ''], layer) => `${layer(id)}是${typeLabel(type)}类型，需要原始运行环境`],
  [/Pen returned no verified HTML for this node\.?/u, () => 'pen.dev 没有返回可验证的 HTML'],
  [/No source geometry is available for (\S+) \(([^)]*)\)\.?/u, ([id = '', what = ''], layer) => `${layer(id)}没有可用的源几何（${what}）`],
  [/Unresolved offline image in (\S+): (\S+)/u, ([id = '', path = ''], layer) => `${layer(id)}有离线图片没有解析出来：${path}`],
  [/Unsupported markup in the CSS preview fragment/u, () => 'CSS 预览片段里有不支持的标记'],
  [/Unresolved vector in the CSS preview fragment/u, () => 'CSS 预览片段里有没解析出来的矢量'],
  [/Layer style contains unsupported block syntax/u, () => '图层样式里有不支持的块级语法'],
]

const warningTranslations: [RegExp, WarningFormat][] = [
  [/^CSS preview fallback for (\S+)\.\s*([\s\S]*)$/u, ([id = '', why = ''], layer) => {
    const reasons = why.split(/\.\s+/u).map(part => part.replace(/[.\s]+$/u, '').trim()).filter(Boolean)
      .map(part => translate(part, reasonTranslations, layer))
    return `${layer(id)}没能用 pen.dev 原生 HTML 导出，已改用 CSS 预览${reasons.length ? `：${reasons.join('；')}。` : '。'}`
  }],
  [/^Pen used the local font (.+)\. The fragment relies on it being installed\.$/u, ([family = '']) =>
    `设计用的是本机字体 ${family}；导出不会打包它，目标机器没装这个字体时文字会退回系统字体。`],
  [/^Pen requested the web font (.+)\. The export could not bundle it, so the fragment uses its local font stack\.$/u, ([family = '']) =>
    `设计用的网络字体 ${family} 没能打包；样式里保留的是本地字体栈，没装这个字体时文字会退回系统字体。`],
  [/^Could not download the web font stylesheet (\S+)\. The fragment keeps its local font stack\.\s*(.*)$/u, ([url = '', why = '']) =>
    `没能下载网络字体样式表 ${url}；样式里保留的是本地字体栈。${why}`],
  [/^Could not download the web font (.+)\. The fragment keeps its local font stack\.\s*(.*)$/u, ([family = '', why = '']) =>
    `没能下载网络字体 ${family}；样式里保留的是本地字体栈。${why}`],
  [/^The downloaded web font (.+) was empty\. The fragment keeps its local font stack\.$/u, ([family = '']) =>
    `下载到的网络字体 ${family} 是空文件；样式里保留的是本地字体栈。`],
  [/^Free-positioned layers in (\S+) retain saved coordinates when resized\. Use flex layout in Pen for reflow\.$/u, ([id = ''], layer) =>
    `${layer(id)}里有自由定位的图层；导出的组件会保留它们保存时的坐标，容器尺寸变化时不会重排，在 Pen 里改成 flex 布局才能跟随容器。`],
  [/^CSS preview groups in (\S+) do not reserve bounds for their positioned children\. Wrap the group in a sized frame for flow layout\.$/u, ([id = ''], layer) =>
    `${layer(id)}里的编组在 CSS 预览下不会给定位子图层预留边界；把编组包进一个有尺寸的画框里才能正常流式排布。`],
  [/^The (width|height) of (\S+) uses its CSS containing block because it fills outside flex layout\.$/u, ([axis = '', id = ''], layer) =>
    `${layer(id)}的${axisLabel(axis)}填满容器但不在 flex 布局里，导出后按 CSS 包含块计算；给它一个确定尺寸更稳。`],
  [/^The fill-container height of (\S+) needs a definite host height or a mount height\.$/u, ([id = ''], layer) =>
    `${layer(id)}的高度是「填满容器」，需要宿主有确定高度，或挂载时传入 height。`],
  [/^The (width|height) of (\S+) depends on fill-container children\. Set a definite size if content collapses\.$/u, ([axis = '', id = ''], layer) =>
    `${layer(id)}的${axisLabel(axis)}依赖「填满容器」的子图层；内容塌陷时给它一个确定尺寸。`],
  [/^The control metadata for (\S+) could not be applied\. Bind a supported control to a containing Pen frame\.$/u, ([id = ''], layer) =>
    `${layer(id)}的控件信息没能应用；把受支持的控件绑定到一个包含它的 Pen 画框上。`],
  [/^Control (\S+) is inside another control and remains a visual layer\. Move it to a separate Pen frame to bind it\.$/u, ([id = ''], layer) =>
    `${layer(id)}这个控件嵌在另一个控件里，只能当普通图层；把它移到单独的 Pen 画框里才能绑定。`],
  [/^Layer (\S+) is unavailable for host bindings in this fragment\.$/u, ([id = ''], layer) => `${layer(id)}在这个片段里无法绑定。`],
  [/^The detached (width|height) of (\S+) uses its saved ([\d.]+)px fallback\.$/u, ([axis = '', id = '', px = ''], layer) =>
    `${layer(id)}脱离布局的${axisLabel(axis)}用的是保存时的 ${px}px。`],
  [/^The detached (width|height) of (\S+) uses the available container size\.$/u, ([axis = '', id = ''], layer) =>
    `${layer(id)}脱离布局的${axisLabel(axis)}用的是容器可用尺寸。`],
  [/^The SVG for (\S+) contains embedded image content\.$/u, ([id = ''], layer) => `${layer(id)}的 SVG 里内嵌了位图内容。`],
  [/^Used source SVG geometry for (\S+)\.\s*([\s\S]*)$/u, ([id = '', why = ''], layer) => `${layer(id)}改用源 SVG 几何：${why}`],
]

function translate(text: string, table: [RegExp, WarningFormat][], layer: Layer) {
  for (const [pattern, format] of table) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    text = text.replace(new RegExp(pattern.source, flags), (...args) => format(args.slice(1, -2) as string[], layer))
  }
  return text
}

export interface ExportNodeResult {
  id: string; name: string; type: string; engine: string; path: string; bytes: number
  css?: string; cssBytes?: number; controls?: unknown; entry?: { import: string }; warnings?: string[]
}

export interface ExportIssueResult { nodeId: string; nodeName?: string; code: string }

function issueText(issue: ExportIssueResult) {
  const layer = issue.nodeName ? `图层「${issue.nodeName}」` : `图层 ${issue.nodeId}`
  return `${layer}的${imageIssueReasons[issue.code] ?? imageIssueReasons.unknown}，已用透明占位图代替，布局不变。`
}

export interface ExportFontResult { family: string; path: string; bytes: number }

export function exportSummary(result: { outputDirectory: string; manifest: string; resourceCount: number; issues?: ExportIssueResult[];
  nodeNames?: Record<string, string>; nodes: ExportNodeResult[]; warnings: string[]; preview?: string;
  fonts?: ExportFontResult[]; pruned?: { files: number; bytes: number } }) {
  const issues = result.issues ?? []
  const names = result.nodeNames ?? {}
  const layer: Layer = id => names[id] ? `图层「${names[id]}」` : `图层 ${id} `
  const warnings: string[] = []
  const seen = new Set<string>()
  for (const warning of [...result.nodes.flatMap(node => node.warnings ?? []), ...result.warnings]) {
    if (seen.has(warning)) continue
    seen.add(warning)
    warnings.push(translate(warning, warningTranslations, layer))
  }
  warnings.push(...issues.map(issueText))
  const fonts = result.fonts ?? []
  const families = [...new Set(fonts.map(font => font.family))]
  return {
    ok: true,
    outputDirectory: result.outputDirectory,
    manifest: result.manifest,
    ...(result.preview && { preview: result.preview, previewFile: basename(result.preview) }),
    resourceCount: result.resourceCount,
    ...(result.pruned?.files && { pruned: result.pruned }),
    fontCount: fonts.length,
    ...(families.length && { fontFamilies: families }),
    fonts: fonts.map(font => ({ family: font.family, file: basename(font.path), bytes: font.bytes })),
    issueCount: issues.length,
    warningCount: warnings.length,
    warnings,
    nodes: result.nodes.map(node => {
      const module = basename(node.path)
      return {
        id: node.id, name: node.name, type: node.type, engine: node.engine, engineLabel: engineLabels[node.engine] ?? node.engine,
        module, cssFile: node.css ? basename(node.css) : undefined, bytes: node.bytes, cssBytes: node.cssBytes,
        import: node.entry?.import ?? `import PenXComponent from "./${module}";`,
        controlCount: Array.isArray(node.controls) ? node.controls.length : 0,
      }
    }),
  }
}
