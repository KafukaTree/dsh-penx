import { inspectImportBrowser, inspectOptionalPencil, inspectPortableImporter } from '../import'

export async function diagnoseImport(root: string) {
  const [portable, browser, pencil] = await Promise.all([inspectPortableImporter(root), inspectImportBrowser(), inspectOptionalPencil(root)])
  const files = portable.files.map(({ name, present }) => ({ name, status: present ? 'found' : 'missing' }))
  const missing = [...files.filter(file => file.status === 'missing').map(file => file.name), ...(portable.playwright ? [] : ['playwright-core'])]
  const anonymousUrl = portable.canCaptureUrl && browser.status === 'found'
  const visualVerification = browser.status === 'found' && portable.playwright && !missing.includes('clip/frame_snapshot.mjs')
  return {
    ok: anonymousUrl && missing.length === 0,
    platform: process.platform,
    runtimeRoot: root,
    portableImporter: {
      status: missing.length ? 'incomplete' : 'ready', files, playwright: portable.playwright ? 'found' : 'missing', missing,
      message: missing.length ? '请重新安装完整的 PenX npm 包。' : '内置网页导入文件和 Playwright Core 齐全。',
    },
    browser,
    optionalPencil: {
      desktop: { status: pencil.appPath ? 'found' : 'not_detected', path: pencil.appPath,
        message: pencil.appPath ? '在常用位置检测到 Pencil 桌面应用。' : '未在常用位置检测到 Pencil 桌面应用。' },
      appResources: { status: pencil.appFolderPath ? 'found' : pencil.configured ? 'invalid_override' : 'not_detected', path: pencil.appFolderPath,
        message: pencil.appFolderPath ? '已找到 Pencil 应用资源。' : pencil.configured ? 'PENX_IMPORT_APP_PATH 指向不可用的 Pencil 应用资源。' : '未在常用位置检测到 Pencil 应用资源。' },
      converter: { status: pencil.converter ? 'found' : 'not_detected', path: pencil.converter,
        message: pencil.converter ? '检测到旧版转换器入口，未测试兼容性。' : '未检测到旧版转换器入口。单独安装 Pencil 桌面版不会让 PenX 获得该转换器。' },
      browserInjection: { status: pencil.injection ? 'found' : 'not_detected', path: pencil.injection,
        message: pencil.injection ? '检测到与旧版转换器同目录的浏览器注入脚本。' : '未检测到与旧版转换器配套的浏览器注入脚本。' },
      message: 'Pencil 桌面版和旧版转换器均为可选项，公开网页和本地采集文件可使用 PenX 内置转换。',
    },
    capabilities: { anonymousUrl, captureFile: true, visualVerification },
  }
}

export function formatImportDiagnosis(report: Awaited<ReturnType<typeof diagnoseImport>>) {
  const line = (label: string, check: { message: string; path?: string }) => `${label}　${check.message}${check.path ? ` ${check.path}` : ''}`
  const { portableImporter, browser, optionalPencil, capabilities } = report
  return [
    `PenX 网页导入自检 (${report.platform})`,
    `运行目录　${report.runtimeRoot}`,
    line('PenX 内置转换', portableImporter),
    ...(portableImporter.missing.length ? [`缺失　${portableImporter.missing.join('、')}`] : []),
    line('浏览器', { ...browser, path: 'executable' in browser ? browser.executable : undefined }),
    `公开网页地址　${capabilities.anonymousUrl ? '依赖检查通过' : '当前不可用'}`,
    `本地采集文件　可导入${capabilities.visualVerification ? '' : '，当前无法用浏览器完成视觉验证'}`,
    line('Pencil 桌面应用（可选）', optionalPencil.desktop),
    line('Pencil 应用资源（可选）', optionalPencil.appResources),
    line('旧版转换器（可选）', optionalPencil.converter),
    line('旧版浏览器脚本（可选）', optionalPencil.browserInjection),
    optionalPencil.message,
  ].join('\n')
}
