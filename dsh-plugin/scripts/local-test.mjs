import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const suites = [
  'scripts/edit-integrity.test.mjs',
  'scripts/design-assets-test.mjs',
  'scripts/component-preview-test.mjs',
  'scripts/design-pages-test.mjs',
  'scripts/native-html-test.mjs',
  'scripts/browser-discovery.test.mjs',
  'scripts/import-doctor-test.mjs',
  'scripts/portable-storage-test.mjs',
  'scripts/review-frames-test.mjs',
  'scripts/measure-test.mjs',
  'scripts/catalog-resources.test.mjs',
  'scripts/live-bridge-test.mjs',
  'scripts/svg-paths.test.mjs',
  'scripts/svg-paints.test.mjs',
  'src/render/render.test.mjs',
  'scripts/page-capture-test.mjs',
  'scripts/page-state-test.mjs',
  ...(process.env.PENX_TEST_ELECTRON ? ['scripts/electron-import.test.mjs'] : []),
  'scripts/home-import-test.mjs',
  '../live-probe/native-recovery-test.mjs',
]

const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...suites], { cwd: root, stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
