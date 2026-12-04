import { existsSync } from 'node:fs'
import { join } from 'node:path'

const pencilThemeFiles = [
  'pencil-theme/Pencil 主题.lib.pen',
  'pencil-theme/Pencil 主题 · 封面.png',
]

export function runtimeSourcePath(root, file) {
  const path = join(root, file)
  return pencilThemeFiles.includes(file) && !existsSync(path) ? join(root, '..', file) : path
}

export const runtimeFiles = [
  ...pencilThemeFiles,
  'clip/frame_snapshot.mjs',
  'pen-import/capture.mjs',
  'pen-import/current-page.js',
  'pen-import/dev-source.mjs',
  'penx_live.html',
  'penx_open_dialog.js',
  'design-kit/penx-blueprint.lib.pen',
  'design-kit/penx-blueprint-system.png',
  'style-previews/penx-blueprint-web.webp',
  'style-previews/penx-blueprint-web-app.webp',
  'style-previews/penx-blueprint-mobile.webp',
  'style-previews/penx-signal.webp',
  'style-previews/penx-column.webp',
  'style-previews/penx-grove.webp',
]

export const runtimeAdditions = {
  'SKILL.md': 'portable-workflow.md',
  'official-skills/guide/README.txt': 'portable-guides.txt',
}
