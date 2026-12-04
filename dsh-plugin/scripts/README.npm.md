# dsh-penx

PenX opens local `.pen` files in DeepSeek Harness. The sidebar and MCP tools work with the same saved files and revisions.

## Windows 快速开始

解压收到的 ZIP。在 DSH 的 **插件 → 添加插件** 中填入 `dsh-penx-VERSION.tgz` 的本机绝对路径，安装并启用。按 DSH 的提示重启。在 PenX 主页点 **从网页导入**，输入 HTTP(S) 地址或本机 `.penx-capture.json` 的绝对路径，再填入页面独有的可见文字。收到演示文件的用户可导入 `import-demo.penx-capture.json`，确认文字填写 `PenX 网页导入成功`。

普通网页导入使用包内的 DOM 采集器和转换器。Windows 上装好 Edge 或 Chrome 即可抓取新网页，已有的 Pencil 1.2.27 可以继续使用。安装目录特殊时，把 Windows 用户环境变量 `PENX_CHROME_PATH` 设为浏览器可执行文件完整路径并重启 DSH。交互画布需要访问 `app.pen.dev`。插件、命令行及浏览器执行本地网页转换，独立 CLI 使用下文标明的 Node 版本。

```powershell
$pkg = (Resolve-Path '.\dsh-penx-VERSION.tgz').Path
dsh plugin --profile desktop add $pkg
dsh plugin --profile desktop exec dsh-penx doctor
```

## Install in DSH

Install the tarball in a compatible DSH Desktop or local Web profile. The bridge and managed MCP connector use the host's Node or Electron executable. The standalone CLI requires Node.js 22.19+ in the 22.x line, or 24+. CSS previews and fresh URL capture use an installed Chrome-compatible browser on the DSH host. Set `PENX_CHROME_PATH` to choose its executable. The interactive panel connects to the host's loopback bridge and loads the Pen editor from `app.pen.dev`.

```sh
PROFILE=desktop
dsh plugin --profile "$PROFILE" add /absolute/path/to/dsh-penx-VERSION.tgz
```

For standalone use, `npm install --global --offline ./dsh-penx-VERSION.tgz` installs the CLI and its runtime dependencies from the release tarball. Run `dsh-penx doctor` (or add `--json`) to check the bundled importer, browser executable, and optional Pencil integrations. If this version is published on npm, DSH can install it by its exact name `dsh-penx@VERSION`. A GitHub Release can distribute the same `.tgz` as a downloadable asset. Visiting a remote page and loading the interactive editor require access to those sites.

For a fresh Web profile, run `dsh --profile penx-demo --from-default-profile web --dump-config >/dev/null` and use `PROFILE=penx-demo`. Start Web with `dsh --profile "$PROFILE" --no-open`. Open **PenX** from the left navigation for a full workspace, or **PenX 画板** in the right sidebar while chatting. The interactive editor loads from `app.pen.dev`. File operations and CSS previews run locally with no additional PenX account.

The package registers `penx-local` through the official DSH MCP manager with on-demand tool loading. If a profile already declares a `penx-local` MCP server, remove the duplicate or disable `dsh-penx-mcp`. To use the standalone CLI, run `dsh-penx --help` from the package's npm bin directory. For other MCP clients, use `dsh-penx mcp` over stdio. Optional native export uses a separately installed Pencil CLI or Pencil app.

## Local boards and styles

Search by board name or folder, switch between recent boards, drafts, and design systems, and choose a sort order. In the workspace you can use a grid or list. The board menu can rename, duplicate, reveal on disk, and move boards to the PenX trash.

The Linux graphical file picker uses Zenity. Files can also be opened by path. On Windows the picker uses Windows Forms, and Reveal opens Explorer. Moving a board to the PenX trash requires a destination on the same volume.

In **设计系统** (Design systems), use **创建副本** (Create copy) on **Pencil 主题** for an editable white-and-gray workspace and component library, or on **PenX 蓝图** (PenX Blueprint) for its design rules, components, and examples. The package includes both libraries and their covers. Your own `.lib.pen` files also appear here after you open them.

PenX also reads systems, styles and previews from locally extracted Pencil assets. On macOS it automatically finds them in `~/Library/Application Support/PenX/import-engine`. If you keep them elsewhere, set `PENX_IMPORT_ENGINE_DIR` to the directory containing `out/data` and `out/editor`. With complete Pencil 1.2.24 or 1.2.26 assets, **设计系统** lists seven provided systems. In **选择风格** (Choose style), **精选** shows three Pencil styles and **全部** lists all 88. The style list is empty when the local Pencil catalog is unavailable.

Choose a platform to preview a style. Select **从此风格新建** to create an editable sample with linked variables, or **给 Agent 使用** to add the style reference to your DSH conversation draft. To find a style, use `dsh-penx skill templates --query swiss` or `read_penx_skill` with `name="templates"` and `query="swiss"`. Each index row gives the ID, name, style and primary color. Continue with `offset=nextOffset`. Read `style/<id>` for the selected style's tokens or add `section="guide"` for its guide. The available styles and examples come from the local installation.

`read_penx_skill()` opens the workflow shipped in this version of PenX. Any separately installed `~/.dsh/skills/pen-local-design/SKILL.md` is a user skill with its own update cycle.

On PenX Home, choose **从网页导入** (Import from webpage). Paste an HTTP or HTTPS address for a fresh anonymous page, or the absolute path of a `.penx-capture.json` file. Enter text unique to that view. The bundled `portable-dom` converter creates editable layers and local assets. Check `status`, `verification.editableTextMatched`, `verification.render.status` and `warnings`. A saved current-format capture can be converted even when no browser is available. The report marks incomplete rendering or asset decoding. For a specific URL layout use `dsh-penx import-page-state --url URL --viewport 1280x800 --wait 500 --expected-text 'Edit settings'`. Older captures and the legacy `dsh-penx import --profile` command can use a separately configured Pencil converter. The old profile option requires that converter. Normal webpage import works directly from the release tarball.

### Import the current browser or app state

Ask the Agent to prepare a page capture kit. Load its `extensionDirectory` in Chromium using **Extensions → Developer mode → Load unpacked**. Open the tab, dialog or menu you want to export, then invoke the extension. Give the Agent the downloaded `.penx-capture.json` and a distinctive piece of visible text. The Agent can import the file, check the resulting layers and open the board. Visible text, including ordinary form values, is part of the export.

For your own Chromium-based application, the same kit returns a `rendererScript`. A UI test can drive its own page into a desired state and capture it directly. For example, in a Playwright test with an existing `page` and the kit paths returned by `prepare_page_capture`, use the following after opening the dialog.

```js
import { writeFile } from 'node:fs/promises'

await page.addScriptTag({ path: kit.rendererScript })
const state = await page.getByRole('dialog').evaluate(root => globalThis.penxPageCapture.capture({ root }))
await writeFile('settings-dialog.penx-capture.json', JSON.stringify(state), { mode: 0o600 })
```

Use the MCP tool `import_page_state` with `capture_file` and `expected_text`, or run `dsh-penx import-page-state --capture settings-dialog.penx-capture.json --expected-text 'Edit settings'`. Omit `--out` for a new PenX draft. Check the verification status and asset warnings before using the result. To prepare a kit from a shell, run `dsh-penx prepare-page-capture ./penx-capture-kit`.

For repeated captures, register states from your app's development host or UI test. In this example `page` is an existing Playwright page and the renderer script is already loaded. The callback should resolve once the intended state is visible.

```js
import { resolve } from 'node:path'
import { startPageSource } from './penx-capture-kit/dev-source.mjs'

const source = await startPageSource({
  sourceFile: resolve('my-app.penx-source.json'),
  capture: () => page.evaluate(() => globalThis.penxPageCapture.capture()),
  states: {
    editSettings: async () => {
      if (!(await page.getByRole('dialog').isVisible())) {
        await page.getByRole('button', { name: 'Edit settings' }).click()
      }
      await page.getByRole('dialog').waitFor()
    },
  },
})
// Run during app or test teardown.
// await source.close()
```

Give the Agent the path of `my-app.penx-source.json`. `list_page_states` lists the views. `import_page_state` accepts `source_file` and optional `state`. Omitting `state` exports the current view. The named callback can change the visible UI. The registration file is private to the local development session.

### Import from an independent Electron project

Run your Electron development entry with `electron --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 .` and open the view you need. An Agent can use the same two tools on macOS, Windows or Linux. Discovery returns the titles and target IDs of renderer windows in that application.

```js
list_page_states({ electron_endpoint: 'http://127.0.0.1:9222' })
import_page_state({
  electron_endpoint: 'http://127.0.0.1:9222', target_id: selectedTarget,
  selector: '#settings', expected_text: 'Notification settings',
})
```

Use the target ID from discovery. Omit `selector` to capture the current viewport. The import reads the existing `file:`, custom-protocol or HTTP(S) document, including its visible dialog and ordinary input values. A native menu, tray icon or system file chooser belongs to the operating system and sits outside this DOM. Keep the debugger on loopback during development. The generated renderer script also works in a project's own Electron UI test. The optional named-state registration uses Unix-domain sockets on macOS and Linux. Windows panel discovery is scoped to the owning bridge.

For a local Web development server, `import_page_state` also accepts `url`, `selector` and `expected_text` together. The URL option opens a fresh browser. A unique selector limits the capture to one visible component. Basic SVGs and local sprite symbols become native editable paths. Other captured standalone SVGs can use a transparent PNG in the editor and their verified SVG source in component exports.

Pencil Desktop can import a local `.fig` file. Save the result as a `.pen` and open it in PenX. A Figma link requires Figma authorization. [Pencil import documentation](https://docs.pen.dev/core-concepts/import-and-export)

## Edit together

Select layers in the canvas and attach the selection to the message. PenX records the board, current revision, and selected node IDs. A short label appears in chat. The full reference includes the local absolute path. If PenX cannot confirm the same board after a revision changes, attach a fresh selection. After an Agent saves, use the panel revision to confirm the editor has loaded that change.

### Derive screens, export components, and review states

For Pen 2.26 files, pages live at the document root. Use `dsh-penx tree board.pen --depth 1` to see page and frame IDs. `dsh-penx new board.pen --page-name Library --name Browse` creates a paged board. A generator can submit its operations using `apply_batch` with `operations_file` and the inspected revision, or the CLI. Use `--within` for edits inside a frame.

```sh
dsh-penx ops board.pen states.json --expect-revision "$REVISION" --dry-run
dsh-penx export-assets board.pen --id header --id list-row --format component --expect-revision "$REVISION" --out ./components
dsh-penx export-assets board.pen --id search-icon --format svg --expect-revision "$REVISION" --out ./icons
dsh-penx review-frames board.pen --id browse --id search --inspect-id row-title --expect-revision "$REVISION" --out ./review.png
```

In the DSH sidebar, select a frame or layer and choose **导出组件**. For MCP, locate the layer with `find_nodes` using `name` or a literal `text` fragment, then call `export_design_assets` with its ID, the saved revision and `format: "component"`. Open the returned `previewUrl` on this machine while the MCP connection is active. Omitting `output_directory` creates a new folder beside the board. Keep the ES modules, stylesheets and assets together. The manifest lists each module path, its control IDs, the renderer and any warnings.

Electron renderers can use the ordinary Web module. For a React or Vue project, add `framework: 'react'` or `framework: 'vue'` to `export_design_assets` with `format: 'component'`. The manifest includes the default import in `nodes[].entry`. These adapters accept a `bindings` prop, optional sizing and `onReady` / `onLoadError`. Install the framework in the consuming application. The local CLI accepts `--framework react` and `--framework vue`.

```js
import { mount } from './components/selection-1.mjs' // Use nodes[0].path from the manifest.

const panel = mount(container, { bindings: {
  'search-field': { element: 'input', label: 'Search', onInput: (event, input) => setQuery(input.value) },
  'apply-button': { element: 'button', onClick: () => applyFilters() },
} })
await panel.ready
// When application state changes:
panel.update({ 'apply-button': { disabled: true } })
// On component disposal:
panel.unmount()
```

Each instance mounts in its own shadow root. Captured buttons, text fields and selects acquire native controls automatically. Hand-drawn control frames take their element type from host bindings. Use saved Pen flex layout for responsive components. Captured free-positioned layouts keep the dimensions of the selected state. The default `html-css` format provides a static document and `svg` exports artwork. The MCP tools `export_design_assets` and `review_frames` offer the same export and review operations as the CLI.

For a captured link, pass `{ [linkId]: { href: '/settings' } }` in `bindings`. For a hand-drawn link, also set `element: 'a'`. Relative paths, URL fragments and HTTP(S) addresses are supported. A link becomes keyboard-accessible when the host supplies its destination. `target: '_blank'` uses `rel="noopener"`. `onClick(event, anchor)` can call `event.preventDefault()` for application routing.

Captured select menus initially contain their visible selection. Supply the application's options and values with `panel.update({ [selectId]: { options: [{ label: 'Active', value: 'active', selected: true }] } })`. Use `panel.getNode(id)` to access a native control for additional host events or focus management.

Native canvas saves accept up to 32 MiB of encoded request data, including the surrounding JSON. PenX checks this size when opening the board. If a save later fails, **下载修改副本** downloads the pending edits as a separate `.pen`. For a board containing numbers outside the native editor’s JSON precision, use `apply_batch` to preserve the original values.

Use the board's own close button to finish pending edits before closing. DSH's sidebar close command releases that sidebar session. Collapsing the sidebar keeps it open.

## Upgrade, roll back, and uninstall

Install the version you want and restart DSH. When rolling back to 0.2.0 or earlier, follow that release's setup instructions. To uninstall, run `dsh plugin --profile "$PROFILE" remove dsh-penx` and restart. Boards, their history and PenX workspace data are kept on disk. Older runtime caches are independent of the new package.
