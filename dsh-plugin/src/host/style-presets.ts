import { DOC_VERSION, type JsonObject } from '../design/document'

export const stylePlatforms = ['web', 'web-app', 'mobile'] as const
export type StylePlatform = typeof stylePlatforms[number]

export const blueprint = { id: 'penx-blueprint', name: 'PenX 蓝图', file: 'design-kit/penx-blueprint.lib.pen' }

export interface StyleEntry extends JsonObject {
  id: string
  name: string
  style: string
  params: Record<string, string>
  previews: Record<string, string>
  source?: 'bundled'
  featuredRank?: number
  useCase?: string
  draftTemplate?: { file: string; frames: Record<StylePlatform, string> }
  palette?: Record<string, string>
  radius?: Record<string, number>
  guide?: string
}

// Saved Agent references and older clients can still request these presets by ID.
export const legacyStyles: readonly StyleEntry[] = [
  {
    id: 'penx-signal',
    name: 'Signal',
    style: 'Technical dashboard',
    params: { headings: 'Inter', body: 'Inter', data: 'IBM Plex Mono', colorPalette: 'Graphite & lime', roundness: 'Compact' },
    palette: {
      'surface.primary': '#151B25', 'surface.secondary': '#202936', 'surface.tertiary': '#283543',
      'foreground.primary': '#F4F7FA', 'foreground.secondary': '#B3C1CF', 'border.subtle': '#3F4E60',
      'accent.primary': '#D3EC80', 'accent.on-primary': '#20280D', 'accent.secondary': '#9FC4E4',
      'status.success': '#9EDAAD', 'status.warning': '#F7CF83', 'status.error': '#FFA8A8',
    },
    radius: { 'rounded.sm': 3, 'rounded.md': 6, 'rounded.lg': 10 },
    guide: 'Use a compact grid for metrics and logs. Align figures in monospace, separate panels with rules, and reserve lime for the main action or active series.',
    source: 'bundled',
    previews: {},
  },
  {
    id: 'penx-column',
    name: 'Column',
    style: 'Editorial publishing',
    params: { headings: 'Lora', body: 'Inter', data: 'IBM Plex Mono', colorPalette: 'Porcelain & cobalt', roundness: 'Square' },
    palette: {
      'surface.primary': '#F8F9FB', 'surface.secondary': '#FFFFFF', 'surface.tertiary': '#E9EEF5',
      'foreground.primary': '#18243A', 'foreground.secondary': '#4E5F78', 'border.subtle': '#CCD4E0',
      'accent.primary': '#274EB6', 'accent.on-primary': '#FFFFFF', 'accent.secondary': '#9D3C32',
      'status.success': '#216343', 'status.warning': '#854700', 'status.error': '#9D3C32',
    },
    radius: { 'rounded.sm': 0, 'rounded.md': 0, 'rounded.lg': 2 },
    guide: 'Lead with a large serif headline. Keep paragraphs in narrow columns, separate sections with fine rules, and use cobalt for links and calls to action.',
    source: 'bundled',
    previews: {},
  },
  {
    id: 'penx-grove',
    name: 'Grove',
    style: 'Service application',
    params: { headings: 'Manrope', body: 'DM Sans', data: 'IBM Plex Mono', colorPalette: 'Mint & pine', roundness: 'Soft' },
    palette: {
      'surface.primary': '#EDF6F0', 'surface.secondary': '#FFFFFF', 'surface.tertiary': '#DBECE1',
      'foreground.primary': '#183329', 'foreground.secondary': '#415A50', 'border.subtle': '#B9D2C4',
      'accent.primary': '#206349', 'accent.on-primary': '#FFFFFF', 'accent.secondary': '#53458C',
      'status.success': '#206349', 'status.warning': '#7B4E14', 'status.error': '#9A3A39',
    },
    radius: { 'rounded.sm': 8, 'rounded.md': 14, 'rounded.lg': 24 },
    guide: 'Group each step in a clear section. Use comfortable spacing, rounded controls and one pine-green action per section. Keep labels left-aligned and pair status colors with text.',
    source: 'bundled',
    previews: {},
  },
  {
    id: blueprint.id,
    name: blueprint.name,
    style: '浅蓝与白',
    params: { headings: 'PingFang SC', body: 'PingFang SC', data: 'Menlo', colorPalette: '浅蓝与白', roundness: '4 / 8 / 12 / 16 / 20' },
    palette: {
      'surface.primary': '#FFFFFF', 'surface.secondary': '#F5F7FA', 'surface.tertiary': '#EDF2FE',
      'foreground.primary': '#0F1115', 'foreground.secondary': '#505C70', 'border.subtle': '#E1E5EE',
      'accent.primary': '#3D70DA', 'accent.on-primary': '#FFFFFF', 'accent.secondary': '#4176E6',
      'status.warning': '#8A520A', 'status.error': '#B4232B',
    },
    radius: { 'rounded.xs': 4, 'rounded.sm': 8, 'rounded.md': 12, 'rounded.lg': 16, 'rounded.xl': 20 },
    guide: '白色承载内容，浅蓝标出分区与选中。主操作用柔和实心蓝和白字，次操作用白底和细边框，禁用态用灰蓝。公共网页用首屏介绍内容，Web App 用列表组织高频任务，手机把主操作放在拇指易触达处。原件含浅色和深色变量。',
    source: 'bundled',
    previews: {},
    draftTemplate: { file: blueprint.file, frames: { web: 'blueprint-web', 'web-app': 'blueprint-web-app', mobile: 'blueprint-mobile' } },
  },
]

const swatchRoles = [
  ['surface.primary', 'Canvas'], ['surface.secondary', 'Panel'], ['foreground.primary', 'Text'],
  ['border.subtle', 'Border'], ['accent.primary', 'Primary'], ['accent.secondary', 'Secondary'],
] as const

export function styledDraft(entry: StyleEntry): JsonObject {
  const variables = Object.fromEntries([
    ...Object.entries(entry.palette ?? {}).map(([name, value]) => [name, { type: 'color', value }]),
    ...Object.entries(entry.radius ?? {}).map(([name, value]) => [name, { type: 'number', value }]),
    ...['headings', 'body', 'captions', 'data'].filter(role => entry.params[role]).map(role =>
      [`font.${role}`, { type: 'string', value: entry.params[role] }]),
  ])
  const token = (name: string, fallback: string | number) => Object.hasOwn(variables, name) ? `$${name}` : fallback
  const canvas = token('surface.primary', '#FFFFFF')
  const text = token('foreground.primary', '#161D28')
  const muted = token('foreground.secondary', text)
  const border = token('border.subtle', '#CCD4E0')
  const headings = token('font.headings', 'Arial')
  const body = token('font.body', headings)
  const data = token('font.data', 'Courier New')
  const swatches = swatchRoles.flatMap(([key, label], index) => {
    const value = entry.palette?.[key]
    return value ? [{
      type: 'frame', id: `swatch${index}`, name: key, layout: 'vertical', width: 'fill_container', height: 'fit_content', gap: 6,
      children: [
        { type: 'rectangle', id: `color${index}`, name: label, width: 'fill_container', height: 52, fill: `$${key}`,
          cornerRadius: token('rounded.sm', 0), stroke: border, strokeWidth: 1, strokeAlignment: 'inner' },
        { type: 'text', id: `label${index}`, name: 'Color role', content: label, fontFamily: body, fontSize: 13, fill: text },
        { type: 'text', id: `hex${index}`, name: 'Hex value', content: value, fontFamily: data, fontSize: 12, fill: muted },
      ],
    }] : []
  })
  const actionFill = token('accent.primary', '#161D28')
  const actionText = token('accent.on-primary', '#FFFFFF')
  return {
    version: DOC_VERSION,
    variables,
    children: [{
      type: 'frame', id: 'style-starter', name: `${entry.name} / Style specimen`, layout: 'vertical',
      x: 0, y: 0, width: 864, height: 'fit_content', padding: 44, gap: 28, fill: canvas, clip: true,
      children: [
        { type: 'frame', id: 'intro', name: 'Typography', layout: 'vertical', width: 'fill_container', height: 'fit_content', gap: 9,
          children: [
            { type: 'text', id: 'category', name: 'Use case', content: entry.style, fontFamily: body, fontSize: 14, fill: muted },
            { type: 'text', id: 'title', name: 'Heading specimen', content: entry.name, fontFamily: headings, fontSize: 56, fontWeight: '700', fill: text },
            ...(entry.source === 'bundled' && entry.guide ? [{
              type: 'text', id: 'brief', name: 'Body specimen', content: entry.guide, fontFamily: body, fontSize: 16,
              textGrowth: 'fixed-width', width: 'fill_container', lineHeight: 1.5, fill: muted,
            }] : []),
          ] },
        { type: 'rectangle', id: 'rule', name: 'Section divider', width: 'fill_container', height: 1, fill: border },
        ...(swatches.length ? [{ type: 'frame', id: 'palette', name: 'Palette', layout: 'horizontal', width: 'fill_container',
          height: 'fit_content', gap: 12, children: swatches }] : []),
        { type: 'frame', id: 'action', name: 'Primary action specimen', layout: 'horizontal', width: 'fit_content',
          height: 'fit_content', padding: [12, 18], cornerRadius: token('rounded.md', 0), fill: actionFill,
          children: [{ type: 'text', id: 'action-label', name: 'Action label', content: 'Primary action', fontFamily: body,
            fontSize: 14, fontWeight: '700', fill: actionText }] },
      ],
    }],
  }
}
